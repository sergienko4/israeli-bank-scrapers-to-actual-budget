/**
 * Registers the portal's auth and API routes over one shared auth view, and
 * keeps the push-device registry in step with the sign-ins that made it.
 */

import type { FastifyInstance } from 'fastify';

import DeviceReconciler from './DeviceReconciler.js';
import registerApiRoutes from './PortalApiRoutes.js';
import buildAuthContext, { type IAuthContextSources } from './PortalAuthContext.js';
import { registerAuthRoutes } from './PortalAuthRoutes.js';
import { registerDeviceSync } from './PortalDeviceRoutes.js';

/**
 * Registers the auth and API routes over one shared auth view, after dropping
 * the push devices that outlived their sign-in while the portal was down. The
 * device sync hook is registered after the auth guard, so only an authorized
 * request can trigger a pass.
 * @param app - Fastify instance.
 * @param sources - The boot runtime, the config store and the runtime stores.
 * @returns Confirmation that the routes are registered.
 */
export default function registerPortalRoutes(
  app: FastifyInstance, sources: IAuthContextSources,
): { registered: true } {
  const { config, stores } = sources;
  const auth = buildAuthContext(sources);
  const { familyStatus } = auth;
  const reconciler = new DeviceReconciler({ devices: stores.devices, familyStatus });
  const bootRuntime = auth.live();
  reconciler.reconcile(bootRuntime);
  registerAuthRoutes(app, { auth, stores });
  registerDeviceSync(app, { auth, reconciler });
  registerApiRoutes(app, { config, stores, auth, reconciler });
  return { registered: true };
}
