/**
 * Durable session-state checks shared by the auth guard and logout. Combines
 * the revocation list with the epoch so a logged-out or pre-epoch cookie is
 * rejected even after a restart.
 */
import type { Procedure } from '../Types/Index.js';
import { fail, isFail, succeed } from '../Types/ProcedureHelpers.js';
import type { ISessionPayload } from './PortalSession.js';
import type SessionEpochStore from './SessionEpochStore.js';
import type SessionRevocationStore from './SessionRevocationStore.js';

/** Checks and mutations the auth routes need from durable session state. */
export default class SessionState {
  /** Whether a damage-triggered epoch repair is still owed. */
  private _damagePending = false;

  /** Highest issue time that triggered the pending repair. */
  private _damageFloor = 0;

  /** Repair floor observed before a failed inconsistent-marker write. */
  private _repairFloor = 0;

  /**
   * Binds the state to the two durable stores.
   * @param _revocations - Logout revocation list.
   * @param _epoch - Minimum accepted issue time and revoked issue-time bound.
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
    const stable = this.settleDamage(now);
    if (isFail(stable)) return stable;
    if (payload.jti !== undefined) {
      const revoked = this._revocations.isRevoked(payload.jti, now);
      if (isFail(revoked)) {
        this.noteRevocationDamage(payload.iat ?? 0, now);
        return revoked;
      }
      if (revoked.data) return fail('Session revoked');
    }
    return this.checkEpoch(payload, now);
  }

  /**
   * Durably revokes a cookie identifier until its expiry.
   *
   * <p>A marker newer than the epoch means the list may have been replaced and
   * lost tombstones. Cut past the marker, durable bound and both live and
   * expired listed bounds before revoking, so an omitted tombstone cannot
   * survive the repair.
   * @param jti - Session identifier.
   * @param expiresAt - Cookie expiry.
   * @param timing - Cookie issue time and the current time.
   * @param timing.iat - Cookie issue time.
   * @param timing.now - Current epoch milliseconds.
   * @returns Procedure success, or a failure when the store cannot save.
   */
  public revoke(
    jti: string, expiresAt: number,
    timing: { iat: number; now?: number },
  ): Procedure<{ revoked: true }> {
    const result = this.revokeInternal(jti, expiresAt, timing);
    if (isFail(result)) this._repairFloor = Math.max(this._repairFloor, timing.iat);
    return result;
  }

  /**
   * Advances the epoch so every older session is rejected.
   * @param now - Current epoch milliseconds.
   * @returns Procedure with the new epoch, or a failure when unavailable.
   */
  public bump(now: number = Date.now()): Procedure<number> {
    const repaired = this.clearInconsistentList(now, 0);
    if (isFail(repaired)) return repaired;
    return this._epoch.bump(now);
  }

  /**
   * Advances the epoch past a cookie's issue time and every readable bound.
   *
   * <p>This is the logout fallback, so it retries the full marker and listed
   * bounds repair when the stores are readable. If they are not, it still cuts
   * past the durable revoked bound.
   * @param iat - Cookie issue time that must stop being accepted.
   * @param now - Current epoch milliseconds.
   * @returns Procedure with the new epoch, or a failure when unavailable.
   */
  public bumpPast(iat: number, now: number = Date.now()): Procedure<number> {
    this._repairFloor = Math.max(this._repairFloor, iat, this._damageFloor);
    const bound = this._epoch.revokedThrough();
    if (isFail(bound)) return fail('Session epoch store is unavailable');
    const marker = this._revocations.marker(now);
    if (!isFail(marker)) this._repairFloor = Math.max(this._repairFloor, iat, marker.data);
    const listed = this._revocations.bounds(now);
    const floor = Math.max(iat, bound.data, this._repairFloor, ...listed.bounds);
    this._repairFloor = floor;
    if (!isFail(marker)) {
      const current = this._epoch.current();
      if (isFail(current)) return fail('Session state is unavailable');
      if (marker.data > current.data && !listed.complete) return this.failCut(current.data, floor);
    }
    const bumped = this._epoch.reconcile(floor + 1, floor);
    if (isFail(bumped)) return bumped;
    this._repairFloor = 0;
    return bumped;
  }

  /**
   * Cuts an expired cookie past its own iat when revocation is healthy.
   *
   * <p>A healthy list still holds every tombstone, so raising only past the
   * expired cookie is enough. If the list is damaged, fall back to the
   * bound-aware cutoff so later revoked cookies cannot be revived.
   * @param iat - Expired cookie's issue time.
   * @returns Procedure with the resulting epoch, or a failure.
   */
  public cutExpired(iat: number): Procedure<number> {
    const marker = this._revocations.marker();
    if (isFail(marker)) return this.bumpPast(iat);
    const current = this._epoch.current();
    if (isFail(current)) {
      this._repairFloor = Math.max(this._repairFloor, iat, marker.data);
      return current;
    }
    if (marker.data > current.data) {
      this._repairFloor = Math.max(this._repairFloor, iat, marker.data);
      return fail('Session state is inconsistent');
    }
    const target = Math.max(iat + 1, marker.data);
    const cut = this._epoch.reconcile(target, 0);
    if (isFail(cut)) this._repairFloor = Math.max(this._repairFloor, iat, marker.data);
    return cut;
  }

  /**
   * Reserves a unique issue time for a new token, never below the epoch.
   * @param now - Current wall-clock milliseconds.
   * @returns Procedure with the issue time, or a failure when state is unusable.
   */
  public issueTime(now: number = Date.now()): Procedure<number> {
    const stable = this.settleDamage(now);
    if (isFail(stable)) return fail('Session state is unavailable');
    const epoch = this._epoch.current();
    if (isFail(epoch)) return epoch;
    const marker = this._revocations.marker(now);
    if (isFail(marker)) {
      this.noteRevocationDamage(0, now);
      return fail('Session state is unavailable');
    }
    if (epoch.data < marker.data) return fail('Session state is inconsistent');
    return this._epoch.reserveIssueTime(now);
  }

  /**
   * Performs one durable revocation without changing the retained floor.
   * @param jti - Session identifier.
   * @param expiresAt - Cookie expiry.
   * @param timing - Cookie issue time and the current time.
   * @param timing.iat - Cookie issue time.
   * @param timing.now - Current epoch milliseconds.
   * @returns Procedure success, or a failure when the store cannot save.
   */
  private revokeInternal(
    jti: string, expiresAt: number,
    timing: { iat: number; now?: number },
  ): Procedure<{ revoked: true }> {
    const now = timing.now ?? Date.now();
    const consistent = this.clearInconsistentList(now, timing.iat);
    if (isFail(consistent)) return consistent;
    const expired = this._revocations.expiredIssuedAt(now);
    if (isFail(expired)) return fail('Session revocation store is unavailable');
    if (expired.data.hasExpired) {
      const raised = this._epoch.reconcile(expired.data.bound + 1, expired.data.bound);
      if (isFail(raised)) {
        this._repairFloor = Math.max(this._repairFloor, timing.iat, expired.data.bound);
        return fail('Session epoch store is unavailable');
      }
    }
    const noted = this._epoch.noteRevoked(timing.iat);
    if (isFail(noted)) return fail('Session epoch store is unavailable');
    return this._revocations.revoke(jti, expiresAt, { iat: timing.iat, now });
  }

  /**
   * Records a bound without clearing a marker-ahead rejection.
   * @param epoch - Current epoch to keep unchanged.
   * @param floor - Observed repair floor to persist.
   * @returns Procedure failure after recording, or the recording failure.
   */
  private failCut(epoch: number, floor: number): Procedure<number> {
    const recorded = this._epoch.reconcile(epoch, floor);
    return isFail(recorded) ? recorded : fail('Session state is incomplete');
  }

  /**
   * Observes the repair floor and whether every bound could be read.
   * @param now - Current epoch milliseconds.
   * @param iat - Issue time of the cookie being logged out.
   * @param marker - Revocation file marker.
   * @returns The observed floor and whether the repair is complete.
   */
  private observedFloor(
    now: number, iat: number, marker: number,
  ): { floor: number; complete: boolean } {
    const listed = this._revocations.bounds(now);
    const durable = this._epoch.revokedThrough();
    const durableFloor = isFail(durable) ? 0 : durable.data;
    const floor = Math.max(
      this._repairFloor, iat, marker, durableFloor, ...listed.bounds,
    );
    this._repairFloor = floor;
    return { floor, complete: !isFail(durable) && listed.complete };
  }

  /**
   * Repairs a revocation marker ahead of the epoch before a revoke write.
   *
   * <p>When the stores agree this is a no-op. When the marker is ahead, cut
   * past the marker, the durable bound and the readable live and expired
   * listed bounds, so no known revoked issue time can survive the repair.
   * @param now - Current epoch milliseconds.
   * @param iat - Issue time of the cookie being logged out.
   * @returns Procedure success when consistent or repaired, or a failure.
   */
  private clearInconsistentList(now: number, iat: number): Procedure<{ consistent: true }> {
    const marker = this._revocations.marker(now);
    if (isFail(marker)) return fail('Session revocation store is unavailable');
    const current = this._epoch.current();
    if (isFail(current)) {
      this._repairFloor = Math.max(this._repairFloor, iat, marker.data);
      return fail('Session epoch store is unavailable');
    }
    if (marker.data <= current.data) return succeed({ consistent: true as const });
    const observed = this.observedFloor(now, iat, marker.data);
    if (!observed.complete) return fail('Session state is unavailable');
    const raised = this._epoch.reconcile(observed.floor + 1, observed.floor);
    if (isFail(raised)) return raised;
    this._repairFloor = 0;
    return succeed({ consistent: true as const });
  }

  /**
   * Returns the repair floor for a pending damage or retained repair.
   * @param now - Current epoch milliseconds.
   * @param marker - Revocation file marker.
   * @returns Procedure with the floor, or a failure when a read fails.
   */
  private settledFloor(now: number, marker: number): Procedure<number> {
    let floor = Math.max(this._repairFloor, this._damageFloor);
    const current = this._epoch.current();
    const isAhead = current.success && marker > current.data;
    if (!current.success || isAhead) floor = Math.max(floor, marker);
    const bound = this._epoch.revokedThrough();
    if (bound.success) floor = Math.max(floor, bound.data);
    const live = this._revocations.latestIssuedAt(now);
    if (live.success) floor = Math.max(floor, live.data);
    const expired = this._revocations.expiredIssuedAt(now);
    if (expired.success) floor = Math.max(floor, expired.data.bound);
    const isComplete = [current, bound, live, expired].every((item) => item.success);
    this._repairFloor = floor;
    return isComplete ? succeed(floor) : fail('Revocation state is unavailable');
  }

  /**
   * Marks damage and raises the epoch past every revoked cookie.
   * @param iat - Issue time of the session that exposed the damage.
   * @param now - Current epoch milliseconds.
   */
  private noteRevocationDamage(iat: number, now: number): void {
    this._damagePending = true;
    const bound = this._epoch.revokedThrough();
    const floor = Math.max(this._damageFloor, bound.success ? bound.data : 0, iat);
    this._damageFloor = floor;
    const target = Math.max(now, floor + 1);
    this._epoch.reconcile(target, floor);
  }

  /**
   * Requires a pending damage repair to succeed before accepting a session.
   * @param now - Current epoch milliseconds.
   * @returns Procedure success when no repair is owed or it succeeded.
   */
  private settleDamage(now: number): Procedure<{ valid: true }> {
    if (!this._damagePending && this._repairFloor === 0) {
      return succeed({ valid: true as const });
    }
    const marker = this._revocations.marker(now);
    if (isFail(marker)) return fail('Revocation state is unavailable');
    const floor = this.settledFloor(now, marker.data);
    if (isFail(floor)) return floor;
    const target = Math.max(floor.data + 1, marker.data);
    const raised = this._epoch.reconcile(target, floor.data);
    if (isFail(raised)) return fail('Revocation state is unavailable');
    this._damagePending = false;
    this._damageFloor = 0;
    this._repairFloor = 0;
    return succeed({ valid: true as const });
  }

  /**
   * Checks the payload's issue time against the durable epoch and marker.
   * @param payload - Signature-verified session payload.
   * @param now - Current epoch milliseconds.
   * @returns Procedure success when the issue time is current.
   */
  private checkEpoch(
    payload: ISessionPayload, now: number,
  ): Procedure<{ valid: true }> {
    const epoch = this._epoch.current();
    if (isFail(epoch)) return epoch;
    const marker = this._revocations.marker(now);
    if (isFail(marker)) {
      this.noteRevocationDamage(payload.iat ?? 0, now);
      return marker;
    }
    if (epoch.data < marker.data) return fail('Session state is inconsistent');
    if (payload.iat === undefined) return succeed({ valid: true as const });
    if (payload.iat < epoch.data) return fail('Session epoch changed');
    return succeed({ valid: true as const });
  }
}
