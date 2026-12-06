/**
 * Logout route: ends the presented cookie session on the server as well as in
 * the browser. The cookie's identifier is revoked until it would expire; when
 * the revocation store cannot record that, the session epoch moves past the
 * cookie's issue time instead. The cookie is cleared either way.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { getLogger } from '../Logger/Index.js';
import type { Procedure } from '../Types/Index.js';
import { fail, isFail, isSuccess, succeed } from '../Types/Index.js';
import { PORTAL_SESSION_COOKIE } from './PortalAuthGuard.js';
import { LOGOUT_MAX, RATE_WINDOW } from './PortalRateLimit.js';
import type { RuntimeAccessor } from './PortalRuntime.js';
import { readSessionIgnoringExpiry } from './PortalSession.js';
import type SessionState from './SessionState.js';

/** Reply and log message when neither revocation nor epoch could be recorded. */
const NOT_RECORDED = 'Logout could not be recorded';

/** Identity of a cookie session that logout can end. */
interface IRevocable {
  readonly jti: string;
  readonly iat: number;
  readonly expires: number;
}

/** What the logout route needs. */
export interface ILogoutDeps {
  /** Accessor returning the current per-request portal runtime. */
  readonly live: RuntimeAccessor;
  /** Durable revocation/epoch state. */
  readonly state: SessionState;
}

/**
 * Reads the presented cookie's identity from its signature alone, so neither
 * a store outage nor a server clock running past its expiry stops logout from
 * ending the session. Access tokens and cookies without an identity are not
 * revocable here.
 * @param req - Incoming logout request.
 * @param secret - Portal session secret.
 * @returns Procedure with the cookie's identity, or a failure when there is
 *   nothing to end.
 */
function revocableOf(req: FastifyRequest, secret: string): Procedure<IRevocable> {
  const raw = req.cookies[PORTAL_SESSION_COOKIE];
  if (!raw) return fail('No session cookie');
  const session = readSessionIgnoringExpiry(raw, secret);
  if (isFail(session)) return session;
  const { typ, jti, iat, expires } = session.data;
  if (typ !== 'cookie' || jti === undefined || iat === undefined) {
    return fail('Session is not revocable');
  }
  return succeed({ jti, iat, expires });
}

/**
 * Records the end of one session: revokes its identifier, or else moves the
 * epoch past its issue time.
 * @param state - Durable revocation/epoch state.
 * @param session - Identity of the session to end.
 * @returns Procedure success once either record is durable.
 */
function endSession(state: SessionState, session: IRevocable): Procedure<{ ended: true }> {
  const timing = { iat: session.iat };
  const revoked = state.revoke(session.jti, session.expires, timing);
  if (isSuccess(revoked)) return succeed({ ended: true as const });
  const bumped = state.bumpPast(session.iat);
  if (isFail(bumped)) return bumped;
  const context = { event: 'logout-fallback-epoch' };
  getLogger().warn('Logout fell back to the session epoch', context);
  return succeed({ ended: true as const });
}

/**
 * Clears the session cookie and ends the presented session on the server.
 * @param req - Incoming logout request.
 * @param reply - Reply used to clear the cookie and answer.
 * @param deps - Live runtime accessor and durable state.
 * @returns The reply: 200, or 503 when the logout could not be recorded.
 */
async function handleLogout(
  req: FastifyRequest, reply: FastifyReply, deps: ILogoutDeps,
): Promise<FastifyReply> {
  const { sessionSecret } = deps.live();
  const session = revocableOf(req, sessionSecret);
  reply.clearCookie(PORTAL_SESSION_COOKIE, { path: '/' });
  if (isFail(session)) return await reply.send({ ok: true });
  const ended = endSession(deps.state, session.data);
  if (isSuccess(ended)) return await reply.send({ ok: true });
  getLogger().error(NOT_RECORDED, { event: 'logout-failed' });
  return await reply.code(503).send({ error: NOT_RECORDED });
}

/**
 * Registers `POST /auth/logout`.
 * @param app - Fastify instance.
 * @param deps - Live runtime accessor and durable state.
 * @returns Confirmation that the logout route is registered.
 */
export default function registerLogoutRoute(
  app: FastifyInstance, deps: ILogoutDeps,
): { registered: true } {
  const limit = { config: { rateLimit: { max: LOGOUT_MAX, timeWindow: RATE_WINDOW } } };
  app.post('/auth/logout', limit, async (req, reply) => await handleLogout(req, reply, deps));
  return { registered: true };
}
