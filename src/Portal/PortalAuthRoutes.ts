/**
 * Portal authentication routes: password login, Google OAuth start/callback,
 * logout, and an /api guard preHandler. Sessions accumulate factors so `both`
 * mode is satisfied only after Google AND password succeed.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { Procedure } from '../Types/Index.js';
import { isFail, succeed } from '../Types/Index.js';
import registerAppRoutes from './AppRoutes.js';
import {
  type ISessionChecks,
  PORTAL_SESSION_COOKIE, registerGuardHook, registerStatusRoute, sessionOf,
} from './PortalAuthGuard.js';
import type PortalConfigStore from './PortalConfigStore.js';
import { type GrantFn, type IGrantArgs, registerGoogleRoutes } from './PortalGoogleRoutes.js';
import registerLogoutRoute from './PortalLogoutRoute.js';
import { verifyPassword } from './PortalPassword.js';
import { LOGIN_MAX, RATE_WINDOW } from './PortalRateLimit.js';
import {
  credentialFingerprint, type IPortalRuntime, portalCookieOptions,
  resolveLiveRuntime, type RuntimeAccessor,
} from './PortalRuntime.js';
import type { ISessionPayload } from './PortalSession.js';
import {
  ACCESS_TTL_MS, COOKIE_TTL_MS, createSession, SESSION_NOT_ISSUED,
} from './PortalSession.js';
import type { IPortalStores } from './PortalStores.js';
import type { FamilyStatus } from './PortalTokenAuth.js';
import SessionState from './SessionState.js';

/** What the legacy token route says when a password alone cannot be enough. */
export const BOTH_MODE_REFUSAL =
  "Password alone cannot satisfy authMode 'both'. Use /auth/app/authorize.";

/**
 * Writes a session cookie, merging the new factor onto the request's prior
 * session only when durable state still accepts it, so a revoked, legacy or
 * pre-epoch cookie can never lend its factor to a fresh one. The cookie is
 * stamped with the current credential fingerprint so a later credential change
 * evicts it, and with an issue time reserved from durable state.
 * @param state - Durable revocation/epoch state.
 * @param args - Request, reply, runtime, and partial factor flags to merge.
 * @returns Procedure success once the cookie is set, or a failure (and no
 *   cookie) when no issue time could be reserved.
 */
function grantFactor(state: SessionState, args: IGrantArgs): Procedure<{ granted: true }> {
  const { req, reply, rt: runtime, factor } = args;
  const prior = sessionOf(req, runtime, { state });
  const issuedAt = state.issueTime();
  if (isFail(issuedAt)) return issuedAt;
  const base = isFail(prior) ? { google: false, password: false } : prior.data;
  const fingerprint = credentialFingerprint(runtime);
  const payload = { ...base, ...factor, fingerprint, typ: 'cookie' as const };
  const options = { ttlMs: COOKIE_TTL_MS, issuedAt: issuedAt.data };
  const token = createSession(payload, runtime.sessionSecret, options);
  const cookieOpts = portalCookieOptions(runtime);
  reply.setCookie(PORTAL_SESSION_COOKIE, token, cookieOpts);
  return succeed({ granted: true as const });
}

/**
 * Binds the factor-granting callback to one durable state instance.
 * @param state - Durable revocation/epoch state.
 * @returns The grant callback shared by password and Google sign-in.
 */
function grantWith(state: SessionState): GrantFn {
  return (args) => grantFactor(state, args);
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

/** Live runtime plus the grant callback a password login needs. */
interface ILoginDeps {
  readonly rt: IPortalRuntime;
  readonly grant: GrantFn;
}

/**
 * Handles a password-login attempt: on success grants the password factor to the
 * session cookie (web SPA flow).
 * @param req - Incoming login request.
 * @param reply - Reply used to set the cookie or send an error.
 * @param deps - Live portal runtime and the grant callback.
 * @returns The reply after sending the login outcome: 200, 401, or 503 when no
 *   session can be issued.
 */
async function handleLogin(
  req: FastifyRequest, reply: FastifyReply, deps: ILoginDeps,
): Promise<FastifyReply> {
  if (!(await passwordMatches(req, deps.rt))) {
    return await reply.code(401).send({ error: 'Invalid password' });
  }
  const granted = deps.grant({ req, reply, rt: deps.rt, factor: { password: true } });
  if (isFail(granted)) return await reply.code(503).send({ error: SESSION_NOT_ISSUED });
  return await reply.send({ ok: true });
}

/** Live runtime plus the durable state a bearer-token request needs. */
interface ITokenDeps {
  readonly rt: IPortalRuntime;
  readonly state: SessionState;
}

/**
 * Mints a password-factor access token stamped with an issue time reserved
 * from durable state.
 * @param deps - Live runtime and durable state.
 * @returns Procedure with the signed token, or a failure when no issue time
 *   could be reserved.
 */
function mintAccessToken(deps: ITokenDeps): Procedure<string> {
  const issuedAt = deps.state.issueTime();
  if (isFail(issuedAt)) return issuedAt;
  const payload = {
    google: false,
    password: true,
    fingerprint: credentialFingerprint(deps.rt),
    typ: 'access' as const,
  };
  const options = { ttlMs: ACCESS_TTL_MS, issuedAt: issuedAt.data };
  const token = createSession(payload, deps.rt.sessionSecret, options);
  return succeed(token);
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
 * @param deps - Live portal runtime and durable session state.
 * @returns The reply after sending `{ token }`, a 401, a 409, or a 503 when no
 *   token can be issued.
 */
async function handleToken(
  req: FastifyRequest, reply: FastifyReply, deps: ITokenDeps,
): Promise<FastifyReply> {
  if (deps.rt.authMode === 'both') {
    return await reply.code(409).send({ error: BOTH_MODE_REFUSAL });
  }
  if (!(await passwordMatches(req, deps.rt))) {
    return await reply.code(401).send({ error: 'Invalid password' });
  }
  const token = mintAccessToken(deps);
  if (isFail(token)) return await reply.code(503).send({ error: SESSION_NOT_ISSUED });
  return await reply.send({ token: token.data });
}

/**
 * Registers the password-login route with a strict per-route rate limit. The
 * password hash is read live per request so a password change saved via the UI
 * applies on the next login without a process restart.
 * @param app - Fastify instance.
 * @param live - Accessor returning the current per-request portal runtime.
 * @param grant - Callback that merges the password factor into the session.
 * @returns Confirmation that the login route is registered.
 */
function registerLoginRoute(
  app: FastifyInstance, live: RuntimeAccessor, grant: GrantFn,
): { registered: true } {
  const loginLimit = { config: { rateLimit: { max: LOGIN_MAX, timeWindow: RATE_WINDOW } } };
  app.post('/auth/login', loginLimit, async (req, reply) => {
    const rt = live();
    return await handleLogin(req, reply, { rt, grant });
  });
  return { registered: true };
}

/**
 * Registers the bearer-token issuance route (`POST /auth/token`) under the same
 * strict rate limit as password login. The password hash is read live per
 * request so a UI password change applies to new tokens without a restart.
 * @param app - Fastify instance.
 * @param live - Accessor returning the current per-request portal runtime.
 * @param state - Durable state that reserves each token's issue time.
 * @returns Confirmation that the token route is registered.
 */
function registerTokenRoute(
  app: FastifyInstance, live: RuntimeAccessor, state: SessionState,
): { registered: true } {
  const tokenLimit = { config: { rateLimit: { max: LOGIN_MAX, timeWindow: RATE_WINDOW } } };
  app.post('/auth/token', tokenLimit, async (req, reply) => {
    const rt = live();
    return await handleToken(req, reply, { rt, state });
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
 * Builds the live refresh-family checker from the portal store bag.
 * @param stores - The portal's runtime stores.
 * @param live - Accessor returning the current runtime.
 * @returns The family checker used by the guard and app routes.
 */
function buildFamilyStatus(
  stores: IPortalStores, live: RuntimeAccessor,
): FamilyStatus {
  return (family) => {
    const rt = live();
    return stores.appTokens(rt.app.refreshTokenTtlDays).familyStatus(family);
  };
}

/**
 * Builds one durable session state from the portal store bag.
 * @param stores - The portal's runtime stores.
 * @returns The revocation/epoch checker.
 */
function buildSessionState(stores: IPortalStores): SessionState {
  return new SessionState(stores.sessionRevocations(), stores.sessionEpoch());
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
  const familyStatus = buildFamilyStatus(deps.stores, live);
  const state = buildSessionState(deps.stores);
  const checks: ISessionChecks = { state, familyStatus };
  const appSessionOf = statefulSessionOf(state);
  const grant = grantWith(state);
  registerStatusRoute(app, live, checks);
  registerLoginRoute(app, live, grant);
  registerTokenRoute(app, live, state);
  registerLogoutRoute(app, { live, state });
  registerGoogleRoutes(app, live, grant);
  registerAppRoutes(app, {
    live, sessionOf: appSessionOf, stores: deps.stores, familyStatus, state,
  });
  registerGuardHook(app, live, checks);
  return { registered: true };
}
