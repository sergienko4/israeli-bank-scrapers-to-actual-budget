/**
 * Device management for app sign-ins: what is signed in, and how to sign it
 * out. Revoking one entry drops the whole refresh-token family, because a
 * rotated token and its predecessor are the same device holding a newer key.
 *
 * The listing is deliberately thin. Everything the store keeps for its own
 * checks - the token hash, the credential fingerprint, the family id - would
 * help an attacker who already reached this endpoint and helps nobody else.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { isSuccess } from '../Types/Index.js';
import type { AppTokenOpener, IAppTokenRecord } from './AppTokenStore.js';
import { RATE_WINDOW, SESSIONS_MAX } from './PortalRateLimit.js';
import { APP_SESSION_LIST_SCHEMA, APP_SESSION_REVOKE_SCHEMA } from './PortalRouteSchemas.js';
import type { RuntimeAccessor } from './PortalRuntime.js';
import { bearerSessionOf, type FamilyStatus } from './PortalTokenAuth.js';

/** Shape of a record id, as minted by the token store. */
const SESSION_ID = /^[\w-]{22}$/;

/** The one path parameter the revoke route takes. */
interface IRevokeParams {
  id: string;
}

/** Collaborators the session routes need, injected to avoid an import cycle. */
export interface IAppSessionDeps {
  live: RuntimeAccessor;
  /** Opens the refresh-token store with the lifetime new tokens get. */
  openTokens: AppTokenOpener;
  /** Live refresh-family check for the caller's access token. */
  familyStatus: FamilyStatus;
}

/** One signed-in device, as shown to the user. */
export interface IAppSessionView {
  id: string;
  deviceName: string;
  issuedAt: number;
  lastUsedAt: number;
  expiresAt: number;
  current: boolean;
}

/**
 * Reduces a stored record to the fields safe to hand back.
 * @param record - The stored refresh-token record.
 * @param family - Family of the calling access token, when it has one.
 * @returns The redacted view of that session.
 */
export function sessionView(record: IAppTokenRecord, family?: string): IAppSessionView {
  return {
    id: record.id,
    deviceName: record.deviceName,
    issuedAt: record.issuedAt,
    lastUsedAt: record.lastUsedAt,
    expiresAt: record.expiresAt,
    current: family !== undefined && record.familyId === family,
  };
}

/**
 * Lists every live app session.
 * @param req - Incoming request.
 * @param reply - Outgoing reply.
 * @param deps - Injected collaborators.
 * @returns The reply, already sent.
 */
function handleList(
  req: FastifyRequest,
  reply: FastifyReply,
  deps: IAppSessionDeps,
): FastifyReply {
  const runtime = deps.live();
  const caller = bearerSessionOf(req, runtime, { familyStatus: deps.familyStatus });
  // A browser cookie session has no family, so nothing is marked as current.
  const family = isSuccess(caller) ? caller.data.family : undefined;
  const tokens = deps.openTokens(runtime.app.refreshTokenTtlDays);
  const records = tokens.list();
  const views = records.map((record) => sessionView(record, family));
  return reply.code(200).send(views);
}

/**
 * Signs one device out, along with every token it rotated through. A token
 * file that cannot be read throws, so the caller is told the sign-out failed
 * instead of that the session does not exist.
 * @param req - Incoming request.
 * @param reply - Outgoing reply.
 * @param deps - Injected collaborators.
 * @returns The reply, already sent.
 * @throws StorageError when the token file cannot be read or saved.
 */
function handleRevoke(
  req: FastifyRequest<{ Params: IRevokeParams }>,
  reply: FastifyReply,
  deps: IAppSessionDeps,
): FastifyReply {
  const sessionId = req.params.id;
  if (!SESSION_ID.test(sessionId)) return reply.code(404).send({ error: 'Unknown session' });
  const runtime = deps.live();
  const tokens = deps.openTokens(runtime.app.refreshTokenTtlDays);
  const isRevoked = tokens.revoke(sessionId);
  if (!isRevoked) return reply.code(404).send({ error: 'Unknown session' });
  return reply.code(200).send({ ok: true });
}

/**
 * Registers the app session management routes under the `/api` guard.
 *
 * The limit literal is declared here rather than at module scope so the
 * protection stays visible to static analysis, which follows it no further than
 * the function that registers the route.
 * @param app - Fastify instance to register on.
 * @param deps - Injected collaborators.
 * @returns A marker confirming registration ran.
 */
export function registerAppSessionRoutes(
  app: FastifyInstance,
  deps: IAppSessionDeps,
): { registered: true } {
  const limit = { config: { rateLimit: { max: SESSIONS_MAX, timeWindow: RATE_WINDOW } } };
  const list = { ...limit, schema: APP_SESSION_LIST_SCHEMA };
  const revoke = { ...limit, schema: APP_SESSION_REVOKE_SCHEMA };
  app.get('/api/app/sessions', list, (req, reply) => handleList(req, reply, deps));
  app.delete<{ Params: IRevokeParams }>(
    '/api/app/sessions/:id', revoke, (req, reply) => handleRevoke(req, reply, deps),
  );
  return { registered: true };
}
