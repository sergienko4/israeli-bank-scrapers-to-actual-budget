/**
 * How a refresh-token rotation is decided.
 *
 * <p>The caller's gate decides, inside the rotation's own read and before
 * anything is saved, whether the presented record may rotate, so a refusal
 * leaves the file untouched. A token that was already rotated may rotate
 * again only within {@link ROTATION_OVERLAP_MS}, for a phone whose reply was
 * lost; {@link overlapSuccessor} finds the token it then replaces, and
 * {@link retirement} is what a rotation sets on the token it spent.
 */

import type { Procedure } from '../Types/Index.js';
import { fail, succeed } from '../Types/Index.js';
import { familyIdOf } from './AppTokenFormat.js';
import type { IAppTokenRecord } from './AppTokenRecords.js';
import { liveRecords } from './AppTokenRecords.js';

/**
 * How long after a rotation the token it retired may be presented again.
 *
 * A refresh whose reply never reached the phone leaves it holding only the
 * spent token, and its retry would otherwise read as theft and sign it out.
 * Within this window the spent token replaces its successor, as long as that
 * successor was never presented, so a family still has one live token and the
 * holder of the replaced one revokes the family when it presents it. The
 * window is counted from the first rotation and is not extended by a re-grant.
 * A rotation keeps the spent record at least until the window ends, so a token
 * rotated in its last two minutes keeps the whole window.
 * A time before the rotation is outside it, so a clock set back cannot
 * stretch it.
 * The app holds a late reply for up to 60 s, so this leaves room for its retry.
 */
export const ROTATION_OVERLAP_MS = 120_000;

/** Decides whether the presented record may rotate, and with what. */
export type RotationGate<T> = (record: IAppTokenRecord) => Procedure<T>;

/** What one gated rotation runs with. */
export interface IRotationCall<T> {
  readonly gate: RotationGate<T>;
  /** Current epoch milliseconds. */
  readonly now: number;
}

/** A rotated token, returned to the client exactly once, and what its gate admitted. */
export interface IGatedRotation<T> {
  record: IAppTokenRecord;
  token: string;
  admitted: T;
}

/**
 * Admits every record, for a rotation nothing else has to agree to.
 * @returns A success.
 */
export function admitAll(): Procedure<true> {
  return succeed(true as const);
}

/** The fields a rotation sets on the record it spent. */
export type Retirement = Required<
  Pick<IAppTokenRecord, 'expiresAt' | 'lastUsedAt' | 'revokedAt' | 'successorId'>
>;

/**
 * What a rotation sets on the record it spent: it is revoked, names the token
 * that replaced it, and is kept until its overlap has passed, even past its
 * own expiry.
 * @param record - The record the rotation spent.
 * @param successorId - Id of the record issued to replace it.
 * @param now - Current epoch milliseconds.
 * @returns The fields to set on the spent record.
 */
export function retirement(record: IAppTokenRecord, successorId: string, now: number): Retirement {
  return {
    revokedAt: now, lastUsedAt: now, successorId,
    expiresAt: Math.max(record.expiresAt, now + ROTATION_OVERLAP_MS + 1),
  };
}

/**
 * Finds the never-presented successor a spent token may still replace.
 *
 * A rotation records on the spent record the id of the token that replaced
 * it, and a re-grant moves that to the token it issues, so the successor is
 * unused exactly while that record is live. A token never rotated has no
 * successor, and neither has one an earlier release spent, which recorded
 * none: both fail closed, as does a family that was signed out.
 * @param records - The unexpired records as read for this rotation.
 * @param spent - The already-revoked record that was presented.
 * @param now - Current epoch milliseconds.
 * @returns Procedure with the successor, or a failure when `now` is outside
 *   the overlap, which it is before the rotation too, or there is none.
 */
export function overlapSuccessor(
  records: readonly IAppTokenRecord[], spent: IAppTokenRecord, now: number,
): Procedure<IAppTokenRecord> {
  const elapsed = now - (spent.revokedAt ?? Number.NEGATIVE_INFINITY);
  if (elapsed < 0 || elapsed > ROTATION_OVERLAP_MS) return fail('Outside the rotation overlap');
  const successor = liveRecords(records, now).find((entry) => entry.id === spent.successorId
    && entry.familyId === spent.familyId);
  if (!successor) return fail('No unused successor');
  return succeed(successor);
}

/**
 * Finds the live family a token names when no record holds the token.
 *
 * A family lives on only through the newest token of it, so a token that
 * names a live family yet has no record was spent by a rotation, and the
 * file has since let it go: presenting it is a replay.
 * @param records - The records as read for this write.
 * @param token - The plaintext refresh token presented by the client.
 * @param now - Current epoch milliseconds.
 * @returns Procedure with the family id, or a failure when the token names no
 *   family, as one from an earlier release does not, or one no longer live.
 */
export function liveFamilyNamedBy(
  records: readonly IAppTokenRecord[], token: string, now: number,
): Procedure<string> {
  const named = familyIdOf(token);
  if (!named.success) return named;
  const live = liveRecords(records, now);
  const isLive = live.some((record) => record.familyId === named.data);
  return isLive ? named : fail('No live family');
}
