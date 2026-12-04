/**
 * Durable session-state checks shared by the auth guard and logout. Combines
 * the revocation list with the epoch so a logged-out or pre-epoch cookie is
 * rejected even after a restart.
 */
import type { Procedure } from '../Types/Index.js';
import { fail, isFail,succeed } from '../Types/ProcedureHelpers.js';
import type { ISessionPayload } from './PortalSession.js';
import type SessionEpochStore from './SessionEpochStore.js';
import type SessionRevocationStore from './SessionRevocationStore.js';

/** Checks and mutations the auth routes need from durable session state. */
export default class SessionState {
  /** Whether a damage-triggered epoch bump is still owed. */
  private _damagePending = false;

  /**
   * Binds the state to the two durable stores.
   * @param _revocations - Logout revocation list.
   * @param _epoch - Minimum accepted issue time.
   */
  constructor(
    private readonly _revocations: SessionRevocationStore,
    private readonly _epoch: SessionEpochStore,
  ) {}

  /**
   * Checks a verified payload against the revocation list and epoch.
   * @param payload - Signature-verified session payload.
   * @param now - Current epoch milliseconds.
   * @returns Procedure success when the session is still live.
   */
  public check(payload: ISessionPayload, now: number = Date.now()): Procedure<{ valid: true }> {
    if (payload.typ === 'cookie' && (payload.jti === undefined || payload.iat === undefined)) {
      return fail('Legacy cookie session rejected');
    }
    if (payload.jti !== undefined) {
      const revoked = this._revocations.isRevoked(payload.jti, now);
      if (isFail(revoked)) {
        this.noteRevocationDamage(now);
        return revoked;
      }
      const isStable = this.settleDamage(now);
      if (isFail(isStable)) return isStable;
      if (revoked.data) return fail('Session revoked');
    }
    return this.checkEpoch(payload, now);
  }

  /**
   * Durably revokes a cookie identifier until its expiry.
   * @param jti - Session identifier.
   * @param expiresAt - Cookie expiry.
   * @param now - Current epoch milliseconds.
   * @returns Procedure success, or a failure when the store cannot save.
   */
  public revoke(
    jti: string, expiresAt: number, now: number = Date.now(),
  ): Procedure<{ revoked: true }> {
    return this._revocations.revoke(jti, expiresAt, now);
  }

  /**
   * Advances the epoch so every older session is rejected.
   * @param now - Current epoch milliseconds.
   * @returns Procedure with the new epoch, or a failure when unavailable.
   */
  public bump(now: number = Date.now()): Procedure<number> {
    return this._epoch.bump(now);
  }

  /**
   * Advances the epoch strictly past a cookie's issue time.
   * @param iat - Cookie issue time that must stop being accepted.
   * @param now - Current epoch milliseconds.
   * @returns Procedure with the new epoch, or a failure when unavailable.
   */
  public bumpPast(iat: number, now: number = Date.now()): Procedure<number> {
    const minimum = iat + 1;
    const target = Math.max(now, minimum);
    return this._epoch.bump(target);
  }

  /**
   * Marks damage and attempts the epoch bump immediately, keeping it pending
   * when the write fails so the next healthy read retries before accepting.
   * @param now - Current epoch milliseconds.
   * @returns Whether a bump is still owed.
   */
  private noteRevocationDamage(now: number): { pending: boolean } {
    this._damagePending = true;
    const bumped = this._epoch.bump(now);
    if (bumped.success) this._damagePending = false;
    return { pending: this._damagePending };
  }

  /**
   * Requires a pending damage bump to succeed before accepting a cookie.
   * @param now - Current epoch milliseconds.
   * @returns Procedure success when no bump is owed or it succeeded.
   */
  private settleDamage(now: number): Procedure<{ valid: true }> {
    if (!this._damagePending) return succeed({ valid: true as const });
    const bumped = this._epoch.bump(now);
    if (isFail(bumped)) return fail('Revocation state is unavailable');
    this._damagePending = false;
    return succeed({ valid: true as const });
  }

  /**
   * Checks the payload's issue time against the durable epoch.
   * @param payload - Signature-verified session payload.
   * @param now - Current epoch milliseconds.
   * @returns Procedure success when the issue time is current.
   */
  private checkEpoch(payload: ISessionPayload, now: number): Procedure<{ valid: true }> {
    if (payload.iat === undefined) return succeed({ valid: true as const });
    const epoch = this._epoch.current(now);
    if (isFail(epoch)) return epoch;
    if (payload.iat < epoch.data) return fail('Session epoch changed');
    return succeed({ valid: true as const });
  }
}
