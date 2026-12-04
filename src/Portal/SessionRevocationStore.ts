/**
 * Durable logout revocation list. A revoked cookie `jti` stays here until the
 * cookie's own expiry, so a copied cookie cannot be replayed after logout even
 * across a restart. The store is initialized at portal boot; absence after
 * that is damage, never an empty list.
 */
import type { IFileSystem } from '../Storage/FileSystemPort.js';
import SecureJsonStore from '../Storage/SecureJsonStore.js';
import type { IStoreSnapshot, ISweepReport } from '../Storage/StoreTypes.js';
import type { Procedure } from '../Types/Index.js';
import { fail, succeed } from '../Types/ProcedureHelpers.js';

/** Record key holding the revoked entries. */
const REVOKED_RECORD = 'revoked';

/** One revoked session identifier. */
interface IRevokedEntry {
  readonly jti: string;
  readonly expiresAt: number;
}

/** The revocation list as read. */
interface ILoadedRevocations {
  readonly entries: IRevokedEntry[];
  readonly isIntact: boolean;
}

/**
 * Parses one stored revocation entry.
 * @param value - A candidate entry.
 * @returns The entry, or null when its shape is invalid.
 */
function toEntry(value: unknown): IRevokedEntry | false {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  if (typeof entry.jti !== 'string' || entry.jti.length === 0) return false;
  if (typeof entry.expiresAt !== 'number' || !Number.isFinite(entry.expiresAt)) return false;
  return { jti: entry.jti, expiresAt: entry.expiresAt };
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
 * Drops entries whose cookie can no longer be presented.
 * @param entries - Stored entries.
 * @param now - Current epoch milliseconds.
 * @returns Entries whose expiry is still in the future.
 */
function prune(entries: readonly IRevokedEntry[], now: number): IRevokedEntry[] {
  return entries.filter((entry) => entry.expiresAt > now);
}

/**
 * Reports whether a snapshot holds exactly what this store writes.
 * @param snapshot - The store's snapshot.
 * @returns True when the file is absent, or holds a valid revocation list.
 */
function isIntactSnapshot(snapshot: IStoreSnapshot): boolean {
  if (snapshot.state !== 'healthy') return snapshot.state === 'absent';
  return Object.keys(snapshot.records).length === 1
    && toEntries(snapshot.records[REVOKED_RECORD]) !== false;
}

/** Persists revoked session identifiers on the portal volume. */
export default class SessionRevocationStore {
  private readonly _store: SecureJsonStore;

  /**
   * Binds the store to one path on one filesystem.
   * @param fileSystem - Injected filesystem access.
   * @param filePath - Absolute path of the session-revocations JSON file.
   */
  constructor(fileSystem: IFileSystem, filePath: string) {
    this._store = new SecureJsonStore(fileSystem, filePath);
  }

  /**
   * Creates the empty revocation file on first deploy. Call at portal boot.
   * @param now - Current epoch milliseconds.
   * @param hadEpoch - Whether the epoch file already existed, meaning a
   *   missing revocation file is damage rather than a cold start.
   * @returns Procedure success when initialized, or a failure when damaged.
   */
  public initialize(now: number = Date.now(), hadEpoch = false): Procedure<{ initialized: true }> {
    const loaded = this.load(now);
    if (loaded.success) return succeed({ initialized: true as const });
    if (loaded.status !== 'absent') return fail(loaded.message);
    if (hadEpoch) {
      return fail('Session revocation store is missing after initialization', { status: 'missing' });
    }
    const created = this._store.commitNew({ [REVOKED_RECORD]: [] });
    if (created.success) return succeed({ initialized: true as const });
    const retry = this.load(now);
    return retry.success
      ? succeed({ initialized: true as const })
      : fail('Could not initialize the session revocation store');
  }

  /**
   * Reports whether a session identifier has been revoked.
   * @param jti - Session identifier from the signed cookie.
   * @param now - Current epoch milliseconds.
   * @returns Procedure with true when revoked; a failure when state is unavailable.
   */
  public isRevoked(jti: string, now: number = Date.now()): Procedure<boolean> {
    const loaded = this.load(now);
    if (!loaded.success) return loaded;
    const isRevoked = loaded.data.entries.some((entry) => entry.jti === jti);
    return succeed(isRevoked);
  }

  /**
   * Durably revokes a session identifier until the cookie expires.
   * @param jti - Session identifier to revoke.
   * @param expiresAt - The cookie's expiry, in epoch milliseconds.
   * @param now - Current epoch milliseconds.
   * @returns Procedure success, or a failure when the store cannot be written.
   */
  public revoke(
    jti: string, expiresAt: number, now: number = Date.now(),
  ): Procedure<{ revoked: true }> {
    const loaded = this.load(now);
    if (!loaded.success) return fail('Session revocation store is unavailable');
    const kept = prune(loaded.data.entries, now).filter((entry) => entry.jti !== jti);
    const entries = [...kept, { jti, expiresAt }];
    const committed = this._store.commit({
      records: { [REVOKED_RECORD]: entries }, shouldQuarantine: false,
    });
    return committed.success
      ? succeed({ revoked: true as const })
      : fail('Could not save the session revocation');
  }

  /**
   * Deletes staged files a killed write left beside the file.
   * @returns How many were removed, or why the directory could not be read.
   */
  public sweepStagedLeftovers(): Procedure<ISweepReport> {
    return this._store.sweepStagedLeftovers();
  }

  /**
   * Reads and validates the revocation list, pruning expired entries.
   * @param now - Current epoch milliseconds.
   * @returns The entries and intactness, or a failure naming absent/damage.
   */
  private load(now: number): Procedure<ILoadedRevocations> {
    const snapshot = this._store.read();
    if (!snapshot.success) return snapshot;
    if (snapshot.data.state === 'absent') {
      return fail('Session revocation store is absent', { status: 'absent' });
    }
    const entries = toEntries(snapshot.data.records[REVOKED_RECORD]);
    if (snapshot.data.state !== 'healthy' || entries === false) {
      return fail('Session revocation store is damaged', { status: 'damaged' });
    }
    return succeed({ entries: prune(entries, now), isIntact: isIntactSnapshot(snapshot.data) });
  }
}
