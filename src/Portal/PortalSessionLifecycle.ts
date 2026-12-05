/**
 * Durable session lifecycle helpers: the logout revocation write and the
 * state/family dependencies built from the portal store bag.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';

import { isFail, isSuccess, type Procedure,succeed } from '../Types/Index.js';
import { credentialFingerprint, type IPortalRuntime, type RuntimeAccessor } from './PortalRuntime.js';
import { type ISessionPayload, readSessionIgnoringExpiry } from './PortalSession.js';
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
 * Revokes one cookie, or cuts past it when it has already expired.
 * @param session - Signature-verified cookie payload.
 * @param state - Durable session state.
 * @param now - Current epoch milliseconds.
 * @returns Procedure success, or a failure when neither write works.
 */
function secureSession(
  session: ISessionPayload, state: SessionState, now: number,
): Procedure<true> {
  const iat = session.iat ?? 0;
  if (session.expires > now && session.jti !== undefined) {
    const revoked = state.revoke(session.jti, session.expires, { iat });
    if (!isFail(revoked)) return succeed(true);
    const bumped = state.bumpPast(iat);
    return isFail(bumped) ? bumped : succeed(true);
  }
  const cut = state.cutExpired(iat);
  return isFail(cut) ? cut : succeed(true);
}

/**
 * Revokes the cookie's durable identifier before clearing it.
 *
 * <p>If the revocation write fails but the epoch can be bumped past the
 * cookie, the cookie is cleared and logout succeeds. If both writes fail,
 * logout reports 5xx and retains the cookie so the caller can retry.
 * <p>A cookie whose fingerprint no longer matches is still revoked while it is
 * unexpired, so restoring the old credentials cannot revive it. An expired
 * stale cookie is skipped to avoid cutting unrelated live sessions.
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
    const session = readSessionIgnoringExpiry(raw, ctx.rt.sessionSecret);
    if (isSuccess(session) && session.data.typ === 'cookie' && session.data.jti !== undefined) {
      const now = Date.now();
      const isStale = session.data.fingerprint !== credentialFingerprint(ctx.rt);
      if (!isStale || session.data.expires > now) {
        const secured = secureSession(session.data, ctx.state, now);
        if (isFail(secured)) return await reply.code(500).send({ error: 'Logout failed' });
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
