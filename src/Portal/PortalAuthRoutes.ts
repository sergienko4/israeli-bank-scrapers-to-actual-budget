/**
 * Portal authentication routes: password login, Google OAuth start/callback,
 * logout, and an /api guard preHandler. Sessions accumulate factors so `both`
 * mode is satisfied only after Google AND password succeed.
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';

import type { Procedure } from '../Types/Index.js';
import { fail, isFail, succeed } from '../Types/Index.js';
import registerAppRoutes from './AppRoutes.js';
import {
  type ISessionChecks,
  PORTAL_SESSION_COOKIE, registerGuardHook, registerStatusRoute, sessionOf,
} from './PortalAuthGuard.js';
import type PortalConfigStore from './PortalConfigStore.js';
import { type IGrantArgs, registerGoogleRoutes } from './PortalGoogleRoutes.js';
import registerLoginRoutes from './PortalLoginRoutes.js';
import {
  credentialFingerprint, type IPortalRuntime, portalCookieOptions,
  resolveLiveRuntime, type RuntimeAccessor,
} from './PortalRuntime.js';
import type { ISessionPayload } from './PortalSession.js';
import { COOKIE_TTL_MS, createSession } from './PortalSession.js';
import { authSessionDeps, logout } from './PortalSessionLifecycle.js';
import type { IPortalStores } from './PortalStores.js';
import type SessionState from './SessionState.js';

/**
 * Writes a session cookie, merging the new factor onto any existing one and
 * stamping it with the current credential fingerprint so a later credential
 * change evicts it. A state failure aborts instead of minting a stale token.
 * @param args - Request, reply, runtime, and partial factor flags to merge.
 * @param state - Durable session state used to reject a revoked prior cookie.
 * @returns Procedure success when the cookie was granted.
 */
function grant(
  args: IGrantArgs, state?: SessionState,
): Procedure<{ granted: true }> {
  const { req, reply, rt: runtime, factor } = args;
  const prior = sessionOf(req, runtime, { state });
  const now = Date.now();
  const issued = state ? state.issueTime() : succeed(now);
  if (isFail(issued)) return fail(issued.message, { status: issued.status });
  const base = isFail(prior) ? { google: false, password: false } : prior.data;
  const fingerprint = credentialFingerprint(runtime);
  const payload = { ...base, ...factor, fingerprint, typ: 'cookie' as const };
  const token = createSession(payload, runtime.sessionSecret, {
    ttlMs: COOKIE_TTL_MS, issuedAt: issued.data,
  });
  const cookieOpts = portalCookieOptions(runtime);
  reply.setCookie(PORTAL_SESSION_COOKIE, token, cookieOpts);
  return succeed({ granted: true as const });
}

/**
 * Builds a live-runtime accessor over the boot runtime + the store's current
 * config, so every route resolves the up-to-date auth mode + credentials.
 * @param boot - Boot-time runtime (source of pinned host/port/secret).
 * @param store - Config store providing the live config per request.
 * @returns Accessor returning the current per-request portal runtime.
 */
function liveAccessor(boot: IPortalRuntime, store: PortalConfigStore): RuntimeAccessor {
  return () => {
    const current = store.raw();
    return resolveLiveRuntime(boot, current);
  };
}

/**
 * Binds the exported cookie reader to one durable state instance.
 * @param state - Durable revocation/epoch state.
 * @returns A cookie reader that checks that state.
 */
function statefulSessionOf(
  state: SessionState,
): (req: FastifyRequest, rt: IPortalRuntime) => Procedure<ISessionPayload> {
  return (req, rt) => sessionOf(req, rt, { state });
}

/** What the auth routes need. */
export interface IAuthRouteDeps {
  /** Boot-time portal runtime (source of pinned host/port/secret). */
  readonly boot: IPortalRuntime;
  /** Shared config store providing the live config per request. */
  readonly config: PortalConfigStore;
  /** The portal's runtime stores, the same bag its start sweep uses. */
  readonly stores: IPortalStores;
}

/**
 * Registers the auth-status + password-login + logout + guard routes. Each route
 * derives a live runtime from the boot runtime + the current config in the store
 * ({@link resolveLiveRuntime}), so an auth-mode or credential change saved via the
 * UI applies on the next request without a restart. Host/port/session secret stay
 * boot-pinned (a live server cannot rebind or rotate its cookie key).
 * @param app - Fastify instance.
 * @param deps - The boot runtime, the config store and the runtime stores.
 * @returns Confirmation that the auth routes are registered.
 */
export function registerAuthRoutes(
  app: FastifyInstance, deps: IAuthRouteDeps,
): { registered: true } {
  const live = liveAccessor(deps.boot, deps.config);
  const { state, familyStatus, issueTime } = authSessionDeps(deps.stores, live);
  const checks: ISessionChecks = { state, familyStatus };
  const appSessionOf = statefulSessionOf(state);
  /**
   * Grants a factor while enforcing durable session state.
   * @param args - Cookie grant arguments.
   * @returns Procedure success when the cookie was granted.
   */
  const grantWithState = (args: IGrantArgs): Procedure<{ granted: true }> =>
    grant(args, state);
  registerStatusRoute(app, live, checks);
  registerLoginRoutes(app, { live, state, grant: grantWithState });
  app.post('/auth/logout', async (req, reply) => await logout(req, reply, { rt: live(), state }));
  registerGoogleRoutes(app, live, (args) => grant(args, state));
  registerAppRoutes(app, {
    live, sessionOf: appSessionOf, stores: deps.stores, familyStatus, issueTime,
  });
  registerGuardHook(app, live, checks);
  return { registered: true };
}
