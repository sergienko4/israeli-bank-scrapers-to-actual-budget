/**
 * The mobile app's push-device routes. A registration records the app sign-in
 * that sent it and the portal sign-in settings it was made under, so the
 * device is dropped once either ends. The portal lists the devices, and
 * removes one, by an id derived from its token rather than by the token.
 */

import { createHash } from 'node:crypto';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { Procedure } from '../Types/Index.js';
import { isFail, succeed } from '../Types/Index.js';
import type DeviceReconciler from './DeviceReconciler.js';
import { deviceCredentialTag } from './DeviceReconciler.js';
import type { IAuthContext } from './PortalAuthContext.js';
import { isApiRoute } from './PortalAuthGuard.js';
import { DEVICES_MAX, RATE_WINDOW } from './PortalRateLimit.js';
import { DEVICE_LIST_SCHEMA, DEVICE_REMOVE_SCHEMA, DEVICE_ROUTE } from './PortalRouteSchemas.js';
import type { IPortalRuntime } from './PortalRuntime.js';
import type { IPortalStores } from './PortalStores.js';
import { bearerSessionOf } from './PortalTokenAuth.js';

/** What the device routes need. */
export interface IDeviceRouteDeps {
  /** Factories for the runtime stores the routes serve. */
  readonly stores: IPortalStores;
  /** The live auth view a registration's bearer is checked against. */
  readonly auth: IAuthContext;
}

/** The app sign-in a registration was sent under; null when it came from the browser. */
interface ISender {
  readonly familyId: string | null;
}

/** The one path parameter the remove route takes. */
interface IRemoveParams {
  readonly id: string;
}

/** How many hex digits of a token's SHA-256 name its device. */
const DEVICE_ID_LENGTH = 12;

/** What keeps the registry in step with the live sign-in settings. */
export interface IDeviceSyncDeps {
  /** The live auth view. */
  readonly auth: IAuthContext;
  /** Drops the devices that outlived their sign-in. */
  readonly reconciler: DeviceReconciler;
}

/**
 * Reads the app sign-in a registration was sent under. A request without an
 * `Authorization` header came from the browser and binds no sign-in. One whose
 * bearer does not verify is refused even when its cookie opened the guard, so
 * a revoked or stale app token can never bind a device.
 * @param req - The registration request.
 * @param rt - The live runtime the bearer is verified against.
 * @param auth - The durable state and family checks.
 * @returns The sender's sign-in, or a failure when its bearer does not verify.
 */
function senderOf(
  req: FastifyRequest, rt: IPortalRuntime, auth: IAuthContext,
): Procedure<ISender> {
  if (req.headers.authorization === undefined) return succeed({ familyId: null });
  const checks = { state: auth.state, familyStatus: auth.familyStatus };
  const session = bearerSessionOf(req, rt, checks);
  return isFail(session) ? session : succeed({ familyId: session.data.family ?? null });
}

/**
 * Registers the phone's Expo push token under the sign-in that sent it. The
 * token's shape is enforced by the route schema. A token registered again
 * moves to the newer sign-in.
 * @param req - Request carrying a JSON `{ token }` body.
 * @param reply - Fastify reply.
 * @param deps - The device store and the live auth view.
 * @returns The reply after sending the outcome: 200, or 401 for a bad bearer.
 */
function handleRegister(
  req: FastifyRequest, reply: FastifyReply, deps: IDeviceRouteDeps,
): FastifyReply {
  const rt = deps.auth.live();
  const sender = senderOf(req, rt, deps.auth);
  if (isFail(sender)) return reply.code(401).send({ error: 'Unauthorized' });
  const { token } = req.body as { token: string };
  const credentialTag = deviceCredentialTag(rt);
  const { familyId } = sender.data;
  const record = { token, familyId, credentialTag, registeredAt: Date.now() };
  deps.stores.devices().add(record);
  return reply.send({ ok: true });
}

/**
 * Removes the phone's Expo push token.
 * @param req - Request carrying a JSON `{ token }` body.
 * @param reply - Fastify reply.
 * @param stores - Factories for the runtime stores the routes serve.
 * @returns The reply after sending the outcome.
 */
function handleUnregister(
  req: FastifyRequest, reply: FastifyReply, stores: IPortalStores,
): FastifyReply {
  const { token } = req.body as { token: string };
  stores.devices().remove(token);
  return reply.send({ ok: true });
}

/**
 * Names a device without revealing its token, which is all it takes to push
 * to that phone.
 * @param token - The Expo push token.
 * @returns The first 12 hex digits of the token's SHA-256.
 */
function deviceIdOf(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, DEVICE_ID_LENGTH);
}

/**
 * Lists the registered devices by id. The family id it shows tells a phone an
 * app sign-in registered from one registered without an app sign-in (null).
 * It is random and no secret, as that sign-in's tokens carry it too: knowing
 * it can sign that phone out, never in.
 * @param reply - Fastify reply.
 * @param stores - Factories for the runtime stores the routes serve.
 * @returns The reply after sending the list.
 * @throws StorageError when the device store cannot be read or is damaged, so
 *   such a store answers 500 instead of an empty list.
 */
function handleList(reply: FastifyReply, stores: IPortalStores): FastifyReply {
  const records = stores.devices().readRecords();
  const views = records.map(({ token, familyId, registeredAt }) => ({
    id: deviceIdOf(token), familyId, registeredAt,
  }));
  return reply.send(views);
}

/**
 * Removes the device a listed id names.
 * @param req - Request whose path carries the device id.
 * @param reply - Fastify reply.
 * @param stores - Factories for the runtime stores the routes serve.
 * @returns The reply after sending the outcome: 200, or 404 when no device has that id.
 * @throws StorageError when the device store cannot be read or is damaged, so
 *   such a store answers 500 instead of 404.
 */
function handleRemove(
  req: FastifyRequest<{ Params: IRemoveParams }>, reply: FastifyReply, stores: IPortalStores,
): FastifyReply {
  const deviceId = req.params.id;
  const removed = stores.devices().removeListedWhere(
    (record) => deviceIdOf(record.token) === deviceId,
  );
  if (removed === 0) return reply.code(404).send({ error: 'Unknown device' });
  return reply.send({ ok: true });
}

/**
 * Registers the routes that list the devices and remove one by id. The limit
 * literal is declared here rather than at module scope so the protection stays
 * visible to static analysis, which follows it no further than the function
 * that registers the route.
 * @param app - Fastify instance.
 * @param stores - Factories for the runtime stores the routes serve.
 * @returns Confirmation that the routes are registered.
 */
function registerDeviceListRoutes(
  app: FastifyInstance, stores: IPortalStores,
): { registered: true } {
  const rateLimit = { max: DEVICES_MAX, timeWindow: RATE_WINDOW };
  const list = { config: { rateLimit }, schema: DEVICE_LIST_SCHEMA };
  const removeConfig = { rateLimit, invalidMessage: 'Invalid device id' };
  const remove = { config: removeConfig, schema: DEVICE_REMOVE_SCHEMA };
  app.get('/api/devices', list, (_req, reply) => handleList(reply, stores));
  app.delete<{ Params: IRemoveParams }>(
    '/api/devices/:id', remove, (req, reply) => handleRemove(req, reply, stores),
  );
  return { registered: true };
}

/**
 * Registers the mobile-app device routes: register and unregister a token
 * (POST/DELETE /api/devices), list the devices (GET /api/devices), and remove
 * one by id (DELETE /api/devices/:id).
 * @param app - Fastify instance.
 * @param deps - The device store and the live auth view.
 * @returns Confirmation that the device routes are registered.
 */
export default function registerDeviceRoutes(
  app: FastifyInstance, deps: IDeviceRouteDeps,
): { registered: true } {
  app.post('/api/devices', DEVICE_ROUTE, (req, reply) => handleRegister(req, reply, deps));
  app.delete('/api/devices', DEVICE_ROUTE, (req, reply) => (
    handleUnregister(req, reply, deps.stores)
  ));
  return registerDeviceListRoutes(app, deps.stores);
}

/**
 * Registers the global preHandler that reconciles the device registry before
 * an API request once a pass is due (see `DeviceReconciler.syncIfDue`). It
 * must be registered after the auth guard, so only an authorized request can
 * trigger a pass.
 * @param app - Fastify instance.
 * @param deps - The live auth view and the reconciler.
 * @returns Confirmation that the hook is registered.
 */
export function registerDeviceSync(
  app: FastifyInstance, deps: IDeviceSyncDeps,
): { registered: true } {
  app.addHook('preHandler', (req, _reply, done) => {
    if (isApiRoute(req)) {
      const rt = deps.auth.live();
      deps.reconciler.syncIfDue(rt);
    }
    done();
  });
  return { registered: true };
}
