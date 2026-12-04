/**
 * Portal authentication routes: password login, Google OAuth start/callback,
 * logout, and an /api guard preHandler. Sessions accumulate factors so `both`
 * mode is satisfied only after Google AND password succeed.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { PortalAuthMode, Procedure } from '../Types/Index.js';
import { fail, isFail, succeed } from '../Types/Index.js';
import registerAppRoutes from './AppRoutes.js';
import { isAuthorized } from './PortalAuthPolicy.js';
import type PortalConfigStore from './PortalConfigStore.js';
import { type IGrantArgs, registerGoogleRoutes } from './PortalGoogleRoutes.js';
import registerLoginRoutes from './PortalLoginRoutes.js';
import { RATE_WINDOW, STATUS_MAX } from './PortalRateLimit.js';
import {
  credentialFingerprint, type IPortalRuntime, portalCookieOptions,
  resolveLiveRuntime, type RuntimeAccessor,
} from './PortalRuntime.js';
import type { ISessionPayload } from './PortalSession.js';
import { COOKIE_TTL_MS, createSession } from './PortalSession.js';
import {
  authSessionDeps, logout, PORTAL_SESSION_COOKIE,
} from './PortalSessionLifecycle.js';
import type { IPortalStores } from './PortalStores.js';
import { bearerSessionOf, type FamilyStatus, verifyToken } from './PortalTokenAuth.js';
import type SessionState from './SessionState.js';

export { BOTH_MODE_REFUSAL } from './PortalLoginRoutes.js';

/** Durable session checks shared by the auth guard and status route. */
export interface ISessionChecks {
  /** Revocation/epoch state; omitted only by legacy callers. */
  readonly state?: SessionState;
  /** Live refresh-family check for bearer tokens. */
  readonly familyStatus?: FamilyStatus;
}

/** Runtime plus durable checks used by the API guard. */
interface IGuardContext {
  readonly rt: IPortalRuntime;
  readonly checks: ISessionChecks;
}

/** Public auth status for the login UI: configured mode + satisfied factors. */
export interface IAuthStatus {
  authMode: PortalAuthMode;
  google: boolean;
  password: boolean;
  email: string | null;
  authorized: boolean;
}

/**
 * Reads and verifies the session cookie from a request, then rejects it unless
 * it was minted as a cookie session and its embedded credential fingerprint
 * still matches the live credentials — so a password rotation or allow-list
 * change evicts every session issued before it, and an API access token cannot
 * be pasted into the cookie to impersonate one.
 * @param req - Incoming request.
 * @param rt - Live runtime carrying the session secret + current credentials.
 * @param checks - Durable revocation/epoch state.
 * @returns Procedure with the session payload, or failure when absent/invalid/stale.
 */
export function sessionOf(
  req: FastifyRequest, rt: IPortalRuntime, checks: ISessionChecks = {},
): Procedure<ISessionPayload> {
  const raw = req.cookies[PORTAL_SESSION_COOKIE];
  if (!raw) return fail('No session cookie');
  return verifyToken(raw, rt, { expected: 'cookie', state: checks.state });
}

/**
 * Resolves the request's session from either transport: the `portal_session`
 * cookie (web SPA) first, then an `Authorization: Bearer` token (native/API
 * clients). Each transport only accepts a token minted for it, but both prove
 * the same factors to the guard.
 * @param req - Incoming request.
 * @param rt - Live runtime carrying the session secret + current credentials.
 * @param checks - Durable and family liveness checks.
 * @returns Procedure with the session payload, or failure when neither is valid.
 */
function resolveSession(
  req: FastifyRequest, rt: IPortalRuntime, checks: ISessionChecks = {},
): Procedure<ISessionPayload> {
  const cookie = sessionOf(req, rt, checks);
  return isFail(cookie) ? bearerSessionOf(req, rt, checks) : cookie;
}

/**
 * Writes a session cookie, merging the new factor onto any existing one and
 * stamping it with the current credential fingerprint so a later credential
 * change evicts it. A session state failure aborts the grant instead of
 * minting a token that the guard would immediately reject.
 * @param args - Request, reply, runtime, and partial factor flags to merge.
 * @param state - Durable session state used to reject a revoked prior cookie.
 * @returns Procedure success when the cookie was granted.
 */
function grant(args: IGrantArgs, state?: SessionState): Procedure<{ granted: true }> {
  const wallClock = Date.now();
  const issued = state ? state.issueTime() : succeed(wallClock);
  if (isFail(issued)) return fail('Session state is unavailable');
  const { req, reply, rt: runtime, factor } = args;
  const prior = sessionOf(req, runtime, { state });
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
 * Whether the request matched a protected `/api/*` route. Decided from the
 * router's matched route template, not the raw URL, so a percent-encoded path
 * like `/%61pi/config` — which Fastify decodes to `/api/config` before route
 * matching — cannot slip past a raw-prefix check and reach a handler unguarded.
 * @param req - Incoming request (this global preHandler runs after routing).
 * @returns True when the matched route path is under `/api/`.
 */
function isApiRoute(req: FastifyRequest): boolean {
  return (req.routeOptions.url ?? '').startsWith('/api/');
}

/**
 * Guards /api/* paths: denies unless the session satisfies the auth mode.
 * @param req - Request.
 * @param reply - Reply.
 * @param ctx - Runtime and durable checks.
 * @returns True when the request may proceed; sends 401 and returns false otherwise.
 */
function guardApi(
  req: FastifyRequest, reply: FastifyReply, ctx: IGuardContext,
): boolean {
  if (!isApiRoute(req)) return true;
  const result = resolveSession(req, ctx.rt, ctx.checks);
  const isAllowed = isFail(result) ? false : isAuthorized(result.data, ctx.rt.authMode);
  if (!isAllowed) reply.code(401).send({ error: 'Unauthorized' });
  return isAllowed;
}

/**
 * Reports the configured auth mode plus which factors the caller's current
 * session already satisfies, so the login UI can show the right next step and
 * acknowledge a completed factor (e.g. Google done, password still pending in
 * `both` mode) instead of re-showing an identical login form.
 * @param req - Incoming request (carries the session cookie).
 * @param rt - Resolved portal runtime.
 * @param checks - Durable and family liveness checks.
 * @returns Auth mode, per-factor flags, email, and overall authorization.
 */
function authStatus(
  req: FastifyRequest, rt: IPortalRuntime, checks: ISessionChecks = {},
): IAuthStatus {
  const result = resolveSession(req, rt, checks);
  const session = isFail(result) ? null : result.data;
  return {
    authMode: rt.authMode,
    google: session?.google ?? false,
    password: session?.password ?? false,
    email: session?.email ?? null,
    authorized: session ? isAuthorized(session, rt.authMode) : false,
  };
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
 * Registers the rate-limited `/auth/status` route reporting the live auth mode
 * plus the caller's satisfied factors.
 * @param app - Fastify instance.
 * @param live - Accessor returning the current per-request portal runtime.
 * @param checks - Durable and family liveness checks.
 * @returns Confirmation that the status route is registered.
 */
function registerStatusRoute(
  app: FastifyInstance, live: RuntimeAccessor, checks: ISessionChecks,
): { registered: true } {
  const statusLimit = { config: { rateLimit: { max: STATUS_MAX, timeWindow: RATE_WINDOW } } };
  app.get('/auth/status', statusLimit, (req, reply) => {
    const rt = live();
    const status = authStatus(req, rt, checks);
    return reply.send(status);
  });
  return { registered: true };
}

/**
 * Registers the global preHandler that guards `/api/*` against the live auth mode.
 * @param app - Fastify instance.
 * @param live - Accessor returning the current per-request portal runtime.
 * @param checks - Durable and family liveness checks.
 * @returns Confirmation that the guard hook is registered.
 */
function registerGuardHook(
  app: FastifyInstance, live: RuntimeAccessor, checks: ISessionChecks,
): { registered: true } {
  app.addHook('preHandler', (req, reply, done) => {
    const rt = live();
    if (guardApi(req, reply, { rt, checks })) done();
  });
  return { registered: true };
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
  const checks = { state, familyStatus };
  /**
   * Reads the portal cookie using durable session state.
   * @param req - Incoming request.
   * @param rt - Live runtime.
   * @returns Procedure with the session payload.
   */
  const appSessionOf = (req: FastifyRequest, rt: IPortalRuntime): Procedure<ISessionPayload> =>
    sessionOf(req, rt, { state });
  /**
   * Grants a factor while enforcing durable session state.
   * @param args - Cookie grant arguments.
   * @returns Confirmation that the cookie was granted.
   */
  const grantWithState = (args: IGrantArgs): Procedure<{ granted: true }> => grant(args, state);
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
