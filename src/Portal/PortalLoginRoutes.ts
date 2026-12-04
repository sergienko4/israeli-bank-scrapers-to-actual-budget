/**
 * Password login and legacy bearer-token issuance. Kept out of
 * PortalAuthRoutes so the guard/route composition stays within its coupling
 * budget.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { IGrantArgs } from './PortalGoogleRoutes.js';
import { verifyPassword } from './PortalPassword.js';
import { LOGIN_MAX, RATE_WINDOW } from './PortalRateLimit.js';
import {
  credentialFingerprint, type IPortalRuntime, type RuntimeAccessor,
} from './PortalRuntime.js';
import { ACCESS_TTL_MS, createSession } from './PortalSession.js';
import type SessionState from './SessionState.js';

/** What the legacy token route says when a password alone cannot be enough. */
export const BOTH_MODE_REFUSAL =
  "Password alone cannot satisfy authMode 'both'. Use /auth/app/authorize.";

/** Cookie-writing callback supplied by the auth route composition. */
export type GrantCookie = (args: IGrantArgs, state?: SessionState) => { granted: true };

/** Dependencies for the login/token routes. */
export interface ILoginRouteDeps {
  readonly live: RuntimeAccessor;
  readonly state: SessionState;
  readonly grant: GrantCookie;
}

/**
 * Verifies the submitted password against the live portal hash.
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
 * @param deps - Live runtime, durable state and cookie writer.
 * @returns The reply after sending the login outcome.
 */
async function handleLogin(
  req: FastifyRequest, reply: FastifyReply, deps: ILoginRouteDeps,
): Promise<FastifyReply> {
  const rt = deps.live();
  if (!(await passwordMatches(req, rt))) {
    return await reply.code(401).send({ error: 'Invalid password' });
  }
  deps.grant({ req, reply, rt, factor: { password: true } }, deps.state);
  return await reply.send({ ok: true });
}

/**
 * Issues a bearer token for native/API clients in password-only mode.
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
    google: false, password: true,
    fingerprint: credentialFingerprint(rt), typ: 'access' as const,
  };
  const token = createSession(payload, rt.sessionSecret, ACCESS_TTL_MS);
  return await reply.send({ token });
}

/**
 * Registers the password-login and bearer-token routes.
 * @param app - Fastify instance.
 * @param deps - Live runtime, durable state and cookie writer.
 * @returns Confirmation that both routes are registered.
 */
export default function registerLoginRoutes(
  app: FastifyInstance, deps: ILoginRouteDeps,
): { registered: true } {
  const limit = { config: { rateLimit: { max: LOGIN_MAX, timeWindow: RATE_WINDOW } } };
  app.post('/auth/login', limit, async (req, reply) => await handleLogin(req, reply, deps));
  app.post('/auth/token', limit, async (req, reply) => {
    const rt = deps.live();
    return await handleToken(req, reply, rt);
  });
  return { registered: true };
}
