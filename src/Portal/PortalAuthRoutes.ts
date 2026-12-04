/**
 * Portal authentication routes: password login, Google OAuth start/callback,
 * logout, and an /api guard preHandler. Sessions accumulate factors so `both`
 * mode is satisfied only after Google AND password succeed.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { PortalAuthMode, Procedure } from '../Types/Index.js';
import { fail, isFail } from '../Types/Index.js';
import registerAppRoutes from './AppRoutes.js';
import { isAuthorized } from './PortalAuthPolicy.js';
import type PortalConfigStore from './PortalConfigStore.js';
import { type IGrantArgs, registerGoogleRoutes } from './PortalGoogleRoutes.js';
import { verifyPassword } from './PortalPassword.js';
import { LOGIN_MAX, RATE_WINDOW, STATUS_MAX } from './PortalRateLimit.js';
import {
  credentialFingerprint, type IPortalRuntime, portalCookieOptions,
  resolveLiveRuntime, type RuntimeAccessor,
} from './PortalRuntime.js';
import type { ISessionPayload } from './PortalSession.js';
import {
  ACCESS_TTL_MS, COOKIE_TTL_MS, createSession,
} from './PortalSession.js';
import type { IPortalStores } from './PortalStores.js';
import { bearerSessionOf, type FamilyStatus, verifyToken } from './PortalTokenAuth.js';

const COOKIE = 'portal_session';

/** What the legacy token route says when a password alone cannot be enough. */
export const BOTH_MODE_REFUSAL =
  "Password alone cannot satisfy authMode 'both'. Use /auth/app/authorize.";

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
 * @returns Procedure with the session payload, or failure when absent/invalid/stale.
 */
export function sessionOf(req: FastifyRequest, rt: IPortalRuntime): Procedure<ISessionPayload> {
  const raw = req.cookies[COOKIE];
  if (!raw) return fail('No session cookie');
  return verifyToken(raw, rt, { expected: 'cookie' });
}

/**
 * Resolves the request's session from either transport: the `portal_session`
 * cookie (web SPA) first, then an `Authorization: Bearer` token (native/API
 * clients). Each transport only accepts a token minted for it, but both prove
 * the same factors to the guard.
 * @param req - Incoming request.
 * @param rt - Live runtime carrying the session secret + current credentials.
 * @param familyStatus - Live refresh-family checker for bearer tokens.
 * @returns Procedure with the session payload, or failure when neither is valid.
 */
function resolveSession(
  req: FastifyRequest, rt: IPortalRuntime, familyStatus?: FamilyStatus,
): Procedure<ISessionPayload> {
  const cookie = sessionOf(req, rt);
  return isFail(cookie) ? bearerSessionOf(req, rt, { familyStatus }) : cookie;
}

/**
 * Writes a session cookie, merging the new factor onto any existing one and
 * stamping it with the current credential fingerprint so a later credential
 * change evicts it.
 * @param args - Request, reply, runtime, and partial factor flags to merge.
 * @returns Confirmation that the cookie was granted.
 */
function grant(args: IGrantArgs): { granted: true } {
  const { req, reply, rt: runtime, factor } = args;
  const prior = sessionOf(req, runtime);
  const base = isFail(prior) ? { google: false, password: false } : prior.data;
  const fingerprint = credentialFingerprint(runtime);
  const payload = { ...base, ...factor, fingerprint, typ: 'cookie' as const };
  const token = createSession(payload, runtime.sessionSecret, COOKIE_TTL_MS);
  const cookieOpts = portalCookieOptions(runtime);
  reply.setCookie(COOKIE, token, cookieOpts);
  return { granted: true };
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
 * @param ctx - Runtime and live family checker.
 * @param ctx.rt - Live runtime.
 * @param ctx.familyStatus - Live refresh-family checker.
 * @returns True when the request may proceed; sends 401 and returns false otherwise.
 */
function guardApi(
  req: FastifyRequest, reply: FastifyReply,
  ctx: { rt: IPortalRuntime; familyStatus?: FamilyStatus },
): boolean {
  if (!isApiRoute(req)) return true;
  const result = resolveSession(req, ctx.rt, ctx.familyStatus);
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
 * @param familyStatus - Live refresh-family checker for bearer tokens.
 * @returns Auth mode, per-factor flags, email, and overall authorization.
 */
function authStatus(
  req: FastifyRequest, rt: IPortalRuntime, familyStatus?: FamilyStatus,
): IAuthStatus {
  const result = resolveSession(req, rt, familyStatus);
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
 * Verifies the submitted password against the live portal hash.
 *
 * A missing hash or a non-string/empty password can never match, so both short-
 * circuit to false before the (costly) scrypt comparison runs.
 * @param req - Incoming request carrying the JSON `{ password }` body.
 * @param rt - Live portal runtime carrying the current password hash.
 * @returns True when the password verifies against the live hash.
 */
async function passwordMatches(req: FastifyRequest, rt: IPortalRuntime): Promise<boolean> {
  const body = req.body as { password?: unknown } | null;
  const password = typeof body?.password === 'string' ? body.password : '';
  const hash = rt.portal.passwordHash ?? '';
  if (!password || !hash) return false;
  return await verifyPassword(password, hash);
}

/**
 * Handles a password-login attempt: on success grants the password factor to the
 * session cookie (web SPA flow).
 * @param req - Incoming login request.
 * @param reply - Reply used to set the cookie or send an error.
 * @param rt - Live portal runtime carrying the current password hash.
 * @returns The reply after sending the login outcome.
 */
async function handleLogin(
  req: FastifyRequest, reply: FastifyReply, rt: IPortalRuntime,
): Promise<FastifyReply> {
  if (!(await passwordMatches(req, rt))) {
    return await reply.code(401).send({ error: 'Invalid password' });
  }
  grant({ req, reply, rt, factor: { password: true } });
  return await reply.send({ ok: true });
}

/**
 * Issues a bearer token for native/API clients: verifies the password and returns
 * the signed session token (password factor + current credential fingerprint) in
 * the JSON body instead of a cookie.
 *
 * In `both` mode the password alone can never open the `/api` guard, so this
 * route refuses rather than handing back a token that would 401 on every call
 * afterwards. A caller that needs `both` has to come through
 * `/auth/app/authorize`, where the second factor can actually be collected.
 * @param req - Incoming token request carrying the JSON `{ password }` body.
 * @param reply - Reply used to send the token or an error.
 * @param rt - Live portal runtime carrying the current password hash + secret.
 * @returns The reply after sending `{ token }`, a 401, or a 409.
 */
async function handleToken(
  req: FastifyRequest, reply: FastifyReply, rt: IPortalRuntime,
): Promise<FastifyReply> {
  if (rt.authMode === 'both') {
    return await reply.code(409).send({ error: BOTH_MODE_REFUSAL });
  }
  if (!(await passwordMatches(req, rt))) {
    return await reply.code(401).send({ error: 'Invalid password' });
  }
  const payload = {
    google: false,
    password: true,
    fingerprint: credentialFingerprint(rt),
    typ: 'access' as const,
  };
  const token = createSession(payload, rt.sessionSecret, ACCESS_TTL_MS);
  return await reply.send({ token });
}

/**
 * Registers the password-login route with a strict per-route rate limit. The
 * password hash is read live per request so a password change saved via the UI
 * applies on the next login without a process restart.
 * @param app - Fastify instance.
 * @param live - Accessor returning the current per-request portal runtime.
 * @returns Confirmation that the login route is registered.
 */
function registerLoginRoute(app: FastifyInstance, live: RuntimeAccessor): { registered: true } {
  const loginLimit = { config: { rateLimit: { max: LOGIN_MAX, timeWindow: RATE_WINDOW } } };
  app.post('/auth/login', loginLimit, async (req, reply) => {
    const rt = live();
    return await handleLogin(req, reply, rt);
  });
  return { registered: true };
}

/**
 * Registers the bearer-token issuance route (`POST /auth/token`) under the same
 * strict rate limit as password login. The password hash is read live per
 * request so a UI password change applies to new tokens without a restart.
 * @param app - Fastify instance.
 * @param live - Accessor returning the current per-request portal runtime.
 * @returns Confirmation that the token route is registered.
 */
function registerTokenRoute(app: FastifyInstance, live: RuntimeAccessor): { registered: true } {
  const tokenLimit = { config: { rateLimit: { max: LOGIN_MAX, timeWindow: RATE_WINDOW } } };
  app.post('/auth/token', tokenLimit, async (req, reply) => {
    const rt = live();
    return await handleToken(req, reply, rt);
  });
  return { registered: true };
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
 * @param familyStatus - Live refresh-family checker for bearer tokens.
 * @returns Confirmation that the status route is registered.
 */
function registerStatusRoute(
  app: FastifyInstance, live: RuntimeAccessor, familyStatus?: FamilyStatus,
): { registered: true } {
  const statusLimit = { config: { rateLimit: { max: STATUS_MAX, timeWindow: RATE_WINDOW } } };
  app.get('/auth/status', statusLimit, (req, reply) => {
    const rt = live();
    const status = authStatus(req, rt, familyStatus);
    return reply.send(status);
  });
  return { registered: true };
}

/**
 * Registers the global preHandler that guards `/api/*` against the live auth mode.
 * @param app - Fastify instance.
 * @param live - Accessor returning the current per-request portal runtime.
 * @param familyStatus - Live refresh-family checker for bearer tokens.
 * @returns Confirmation that the guard hook is registered.
 */
function registerGuardHook(
  app: FastifyInstance, live: RuntimeAccessor, familyStatus?: FamilyStatus,
): { registered: true } {
  app.addHook('preHandler', (req, reply, done) => {
    const rt = live();
    if (guardApi(req, reply, { rt, familyStatus })) done();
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
  /**
   * Checks whether an access token's refresh family is still live.
   * @param family - Family id from the access token.
   * @returns Procedure with true when the family is live.
   */
  const familyStatus: FamilyStatus = (family) => {
    const rt = live();
    const tokens = deps.stores.appTokens(rt.app.refreshTokenTtlDays);
    return tokens.familyStatus(family);
  };
  registerStatusRoute(app, live, familyStatus);
  registerLoginRoute(app, live);
  registerTokenRoute(app, live);
  app.post('/auth/logout', (_req, reply) => reply.clearCookie(COOKIE, { path: '/' }).send({ ok: true }));
  registerGoogleRoutes(app, live, grant);
  registerAppRoutes(app, {
    live, sessionOf, stores: deps.stores, familyStatus,
  });
  registerGuardHook(app, live, familyStatus);
  return { registered: true };
}
