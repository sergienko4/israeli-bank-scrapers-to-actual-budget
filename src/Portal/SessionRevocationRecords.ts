/**
 * Revocation-file records and validation. Kept separate from the store so the
 * store stays within its file-size budget.
 */
import type { IStoreSnapshot } from '../Storage/StoreTypes.js';
import type { Procedure } from '../Types/Index.js';
import { fail, succeed } from '../Types/ProcedureHelpers.js';

/** Record key holding the revoked entries. */
export const REVOKED_RECORD = 'revoked';

/** Record key holding the epoch this file was built for. */
export const EPOCH_RECORD = 'epoch';

/** Record key marking a first deployment whose epoch is not written yet. */
export const BOOTSTRAP_RECORD = 'bootstrap';

/** One revoked session identifier. */
export interface IRevokedEntry {
  readonly jti: string;
  readonly expiresAt: number;
  /** Issue time the cookie was stamped with. */
  readonly iat: number;
}

/** The newest expired tombstone bound, and whether any expired. */
export interface IExpiredBound {
  readonly hasExpired: boolean;
  readonly bound: number;
}

/** The revocation list as read. */
export interface ILoadedRevocations {
  readonly entries: IRevokedEntry[];
  readonly allEntries: IRevokedEntry[];
  readonly marker: number | false;
  readonly isBootstrap: boolean;
  readonly expiredBound: IExpiredBound;
}

/**
 * Reports whether a stored issue time is valid.
 * @param value - Candidate issue time.
 * @returns True when it is a finite non-negative number.
 */
function isValidIat(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * Parses one stored revocation entry.
 * @param value - A candidate entry.
 * @returns The entry, or false when its shape is invalid.
 */
function toEntry(value: unknown): IRevokedEntry | false {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  if (typeof entry.jti !== 'string' || entry.jti.length === 0) return false;
  if (typeof entry.expiresAt !== 'number' || !Number.isFinite(entry.expiresAt)) return false;
  if (!isValidIat(entry.iat)) return false;
  return { jti: entry.jti, expiresAt: entry.expiresAt, iat: entry.iat as number };
}

/**
 * Parses the stored revocation list.
 * @param value - The stored `revoked` record.
 * @returns The entries, or false when the record is not a valid list.
 */
function toEntries(value: unknown): IRevokedEntry[] | false {
  if (!Array.isArray(value)) return false;
  const entries: IRevokedEntry[] = [];
  for (const candidate of value) {
    const entry = toEntry(candidate);
    if (!entry) return false;
    entries.push(entry);
  }
  return entries;
}

/**
 * Parses the file's epoch marker.
 * @param value - The stored `epoch` record.
 * @returns The epoch, or false when absent/invalid.
 */
function toMarker(value: unknown): number | false {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : false;
}

/**
 * Drops entries whose cookie can no longer be presented.
 * @param entries - Stored entries.
 * @param now - Current epoch milliseconds.
 * @returns Entries whose expiry is still in the future.
 */
export function prune(entries: readonly IRevokedEntry[], now: number): IRevokedEntry[] {
  return entries.filter((entry) => entry.expiresAt > now);
}

/**
 * Returns the newest issue time among tombstones that have expired.
 * @param entries - Stored entries.
 * @param now - Current epoch milliseconds.
 * @returns The newest issue time being discarded, or no bound.
 */
function expiredBound(entries: readonly IRevokedEntry[], now: number): IExpiredBound {
  let bound = 0;
  let hasExpired = false;
  for (const entry of entries) {
    if (entry.expiresAt > now) continue;
    if (!hasExpired || entry.iat > bound) bound = entry.iat;
    hasExpired = true;
  }
  return { hasExpired, bound };
}

/**
 * Reports whether stored records hold only keys and a bootstrap flag this store writes.
 * @param records - The store's records.
 * @param bootstrap - The stored bootstrap value.
 * @returns True when every key is known and bootstrap is absent or true.
 */
function isIntactRecords(
  records: Readonly<Record<string, unknown>>, bootstrap: unknown,
): boolean {
  return Object.keys(records).every((key) => key === REVOKED_RECORD
    || key === EPOCH_RECORD || key === BOOTSTRAP_RECORD)
    && (bootstrap === undefined || bootstrap === true);
}

/**
 * Parses and validates a readable revocation snapshot.
 * @param snapshot - The store's snapshot.
 * @param now - Current epoch milliseconds.
 * @returns The loaded state, or a failure naming stale/damaged.
 */
export function parseStored(
  snapshot: IStoreSnapshot, now: number,
): Procedure<ILoadedRevocations> {
  const records = snapshot.records;
  const entries = toEntries(records[REVOKED_RECORD]);
  const marker = toMarker(records[EPOCH_RECORD]);
  const bootstrap = records[BOOTSTRAP_RECORD];
  if (snapshot.state !== 'healthy' || entries === false
    || !isIntactRecords(records, bootstrap)) {
    return fail('Session revocation store is damaged', { status: 'damaged' });
  }
  if (marker === false) {
    return fail('Session revocation store has no epoch marker', { status: 'stale' });
  }
  return succeed({
    entries: prune(entries, now), allEntries: entries, marker,
    isBootstrap: bootstrap === true, expiredBound: expiredBound(entries, now),
  });
}
