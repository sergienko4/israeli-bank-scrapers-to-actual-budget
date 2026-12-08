/**
 * Portal auth guard and status checks. Kept out of PortalAuthRoutes so the
 * route composition stays within its coupling budget.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { PortalAuthMode, Procedure } from '../Types/Index.js';
import { fail, isFail } from '../Types/Index.js';
import { isAuthorized } from './PortalAuthPolicy.js';
import { RATE_WINDOW, STATUS_MAX } from './PortalRateLimit.js';
import type { IPortalRuntime, RuntimeAccessor } from './PortalRuntime.js';
import type { ISessionPayload } from './PortalSession.js';
import { bearerSessionOf, type FamilyStatus, verifyToken } from './PortalTokenAuth.js';
import type SessionState from './SessionState.js';

/** Cookie carrying the signed portal session. */
export const PORTAL_SESSION_COOKIE = 'portal_session';

/** Durable checks shared by the guard and status route. */
export interface ISessionChecks {
  /** Revocation/epoch state. */
  readonly state?: SessionState;
  /** Live refresh-family checker for bearer tokens. */
  readonly familyStatus?: FamilyStatus;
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
 * @param checks - Durable state and family liveness checks.
 * @returns Procedure with the session payload, or failure when neither is valid.
 */
function resolveSession(
  req: FastifyRequest, rt: IPortalRuntime, checks: ISessionChecks = {},
): Procedure<ISessionPayload> {
  const cookie = sessionOf(req, rt, checks);
  return isFail(cookie) ? bearerSessionOf(req, rt, checks) : cookie;
}

/**
 * Whether the request matched a protected `/api/*` route. Decided from the
 * router's matched route template, not the raw URL, so a percent-encoded path
 * like `/%61pi/config` — which Fastify decodes to `/api/config` before route
 * matching — cannot slip past a raw-prefix check and reach a handler unguarded.
 * @param req - Incoming request (this global preHandler runs after routing).
 * @returns True when the matched route path is under `/api/`.
 */
export function isApiRoute(req: FastifyRequest): boolean {
  return (req.routeOptions.url ?? '').startsWith('/api/');
}

/**
 * Guards /api/* paths: denies unless the session satisfies the auth mode.
 * @param req - Request.
 * @param reply - Reply.
 * @param ctx - Runtime and durable checks.
 * @param ctx.rt - Live runtime.
 * @param ctx.checks - Durable state and family liveness checks.
 * @returns True when the request may proceed; sends 401 and returns false otherwise.
 */
function guardApi(
  req: FastifyRequest, reply: FastifyReply,
  ctx: { rt: IPortalRuntime; checks: ISessionChecks },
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
 * @param checks - Durable state and family liveness checks.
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
 * Registers the rate-limited `/auth/status` route reporting the live auth mode
 * plus the caller's satisfied factors.
 * @param app - Fastify instance.
 * @param live - Accessor returning the current per-request portal runtime.
 * @param checks - Durable state and family liveness checks.
 * @returns Confirmation that the status route is registered.
 */
export function registerStatusRoute(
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
 * @param checks - Durable state and family liveness checks.
 * @returns Confirmation that the guard hook is registered.
 */
export function registerGuardHook(
  app: FastifyInstance, live: RuntimeAccessor, checks: ISessionChecks,
): { registered: true } {
  app.addHook('preHandler', (req, reply, done) => {
    const rt = live();
    if (guardApi(req, reply, { rt, checks })) done();
  });
  return { registered: true };
}
