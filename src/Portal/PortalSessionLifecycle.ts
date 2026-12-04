/**
 * Durable session lifecycle helpers: the logout revocation write and the
 * state/family dependencies built from the portal store bag.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';

import { isFail, isSuccess, type Procedure } from '../Types/Index.js';
import type { IPortalRuntime, RuntimeAccessor } from './PortalRuntime.js';
import { readSession } from './PortalSession.js';
import type { IPortalStores } from './PortalStores.js';
import type { FamilyStatus } from './PortalTokenAuth.js';
import SessionState from './SessionState.js';

/** Cookie carrying the signed portal session. */
export const PORTAL_SESSION_COOKIE = 'portal_session';

/** Runtime plus durable state used by password login and logout. */
export interface ISessionContext {
  readonly rt: IPortalRuntime;
  readonly state: SessionState;
}

/**
 * Revokes the cookie's durable identifier before clearing it. A failed write
 * bumps the epoch and reports 5xx, so the old cookie cannot keep working.
 * @param req - Logout request.
 * @param reply - Reply used to clear the cookie.
 * @param ctx - Live runtime and durable session state.
 * @returns The reply after logout.
 */
export async function logout(
  req: FastifyRequest, reply: FastifyReply, ctx: ISessionContext,
): Promise<FastifyReply> {
  const raw = req.cookies[PORTAL_SESSION_COOKIE];
  if (raw) {
    const session = readSession(raw, ctx.rt.sessionSecret);
    if (isSuccess(session) && session.data.typ === 'cookie' && session.data.jti !== undefined) {
      const revoked = ctx.state.revoke(
        session.data.jti, session.data.expires, { iat: session.data.iat ?? 0 },
      );
      if (isFail(revoked)) {
        const bumped = ctx.state.bumpPast(session.data.iat ?? 0);
        if (isFail(bumped)) {
          return await reply.code(500).send({ error: 'Logout failed' });
        }
      }
    }
  }
  return await reply.clearCookie(PORTAL_SESSION_COOKIE, { path: '/' }).send({ ok: true });
}

/**
 * Builds the durable session state and family checker from the store bag.
 * @param stores - The portal's runtime stores.
 * @param live - Accessor returning the current runtime.
 * @returns The state, family checker and issue-time source used by the auth routes.
 */
export function authSessionDeps(
  stores: IPortalStores, live: RuntimeAccessor,
): { state: SessionState; familyStatus: FamilyStatus; issueTime: () => Procedure<number> } {
  const state = new SessionState(stores.sessionRevocations(), stores.sessionEpoch());
  /**
   * Checks whether an access token's refresh family is still live.
   * @param family - Family id from the access token.
   * @returns Procedure with true when the family is live.
   */
  function familyStatus(family: string): Procedure<boolean> {
    const rt = live();
    const tokens = stores.appTokens(rt.app.refreshTokenTtlDays);
    return tokens.familyStatus(family);
  }
  /**
   * Returns the earliest issue time a new token may use.
   * @returns Procedure with the issue time.
   */
  function issueTime(): Procedure<number> {
    return state.issueTime();
  }
  return { state, familyStatus, issueTime };
}
