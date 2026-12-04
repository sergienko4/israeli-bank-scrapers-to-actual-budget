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
import { COOKIE_TTL_MS } from './PortalSession.js';

/** Record key holding the revoked entries. */
const REVOKED_RECORD = 'revoked';

/** Record key holding the epoch this file was built for. */
const EPOCH_RECORD = 'epoch';

/** Record key marking a first deployment whose epoch is not written yet. */
const BOOTSTRAP_RECORD = 'bootstrap';

/** One revoked session identifier. */
interface IRevokedEntry {
  readonly jti: string;
  readonly expiresAt: number;
  /** Issue time, when the writer recorded it. */
  readonly iat?: number;
}

/** The revocation list as read. */
interface ILoadedRevocations {
  readonly entries: IRevokedEntry[];
  readonly marker: number | false;
  readonly isBootstrap: boolean;
  readonly expiredBound: number;
}

/**
 * Reports whether an optional stored issue time is valid.
 * @param value - Candidate issue time.
 * @returns True when absent, or a finite non-negative number.
 */
function isValidIat(value: unknown): boolean {
  return value === undefined
    || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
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
  return entry.iat === undefined
    ? { jti: entry.jti, expiresAt: entry.expiresAt }
    : { jti: entry.jti, expiresAt: entry.expiresAt, iat: entry.iat as number };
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
function prune(entries: readonly IRevokedEntry[], now: number): IRevokedEntry[] {
  return entries.filter((entry) => entry.expiresAt > now);
}

/**
 * Returns the newest issue time among tombstones that have expired.
 * @param entries - Stored entries.
 * @param now - Current epoch milliseconds.
 * @returns The newest issue time being discarded, or 0 when none expired.
 */
function expiredBound(entries: readonly IRevokedEntry[], now: number): number {
  let bound = 0;
  for (const entry of entries) {
    if (entry.expiresAt > now) continue;
    const iat = entry.iat ?? Math.max(0, entry.expiresAt - COOKIE_TTL_MS);
    if (iat > bound) bound = iat;
  }
  return bound;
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
   * Creates or validates the revocation file at portal boot.
   * @param now - Current epoch milliseconds.
   * @param expectedEpoch - Persisted epoch, when the store already existed.
   * @returns Procedure success when initialized, or a failure when damaged/stale.
   */
  public initialize(
    now: number = Date.now(), expectedEpoch?: number,
  ): Procedure<{ initialized: true }> {
    const loaded = this.load(now);
    if (loaded.success) return succeed({ initialized: true as const });
    if (loaded.status !== 'absent') {
      return fail(loaded.message, { status: loaded.status });
    }
    if (expectedEpoch !== undefined) {
      return fail('Session revocation store is missing after initialization', { status: 'missing' });
    }
    const created = this._store.commitNew({ [REVOKED_RECORD]: [], [EPOCH_RECORD]: now });
    if (created.success) return succeed({ initialized: true as const });
    const retry = this.load(now);
    if (retry.success) return succeed({ initialized: true as const });
    return fail('Could not initialize the session revocation store');
  }

  /**
   * Creates a revocation file marked as an incomplete first deployment.
   * @param now - Current epoch milliseconds.
   * @returns Procedure success when the file is present and readable.
   */
  public initializeBootstrap(now: number = Date.now()): Procedure<{ initialized: true }> {
    const loaded = this.load(now);
    if (loaded.success) return succeed({ initialized: true as const });
    if (loaded.status !== 'absent') {
      return fail(loaded.message, { status: loaded.status });
    }
    const records = { [REVOKED_RECORD]: [], [EPOCH_RECORD]: now, [BOOTSTRAP_RECORD]: true };
    const created = this._store.commitNew(records);
    if (created.success) return succeed({ initialized: true as const });
    const retry = this.load(now);
    if (retry.success) return succeed({ initialized: true as const });
    return fail('Could not initialize the session revocation store');
  }

  /**
   * Reports whether the file is still an incomplete first deployment.
   * @param now - Current epoch milliseconds.
   * @returns Procedure with true when the bootstrap marker is present.
   */
  public isBootstrap(now: number = Date.now()): Procedure<boolean> {
    const loaded = this.load(now);
    return loaded.success ? succeed(loaded.data.isBootstrap) : loaded;
  }

  /**
   * Removes the bootstrap marker once the epoch file exists.
   * @param now - Current epoch milliseconds.
   * @returns Procedure success, or a failure when the flag cannot be cleared.
   */
  public completeBootstrap(now: number = Date.now()): Procedure<{ initialized: true }> {
    const loaded = this.load(now);
    if (!loaded.success) return loaded;
    if (!loaded.data.isBootstrap) return succeed({ initialized: true as const });
    const committed = this._store.commit({
      records: { [REVOKED_RECORD]: loaded.data.entries, [EPOCH_RECORD]: loaded.data.marker },
      shouldQuarantine: false,
    });
    if (committed.success) return succeed({ initialized: true as const });
    return fail('Could not complete the session revocation store');
  }

  /**
   * Reports whether the revocation file exists and is readable.
   * @param now - Current epoch milliseconds.
   * @returns Procedure with true when present, or a failure when damaged.
   */
  public exists(now: number = Date.now()): Procedure<boolean> {
    const loaded = this.load(now);
    if (loaded.success) return succeed(true);
    if (loaded.status === 'absent') return succeed(false);
    return fail(loaded.message, { status: loaded.status });
  }

  /**
   * Returns the newest issue time among the revoked cookies.
   * @param now - Current epoch milliseconds.
   * @returns Procedure with the bound, or a failure when unreadable.
   */
  public latestIssuedAt(now: number = Date.now()): Procedure<number> {
    const loaded = this.load(now);
    if (!loaded.success) return loaded;
    let latest = 0;
    for (const entry of loaded.data.entries) {
      const issuedAt = entry.iat ?? Math.max(0, entry.expiresAt - COOKIE_TTL_MS);
      if (issuedAt > latest) latest = issuedAt;
    }
    return succeed(latest);
  }

  /**
   * Returns the newest issue time among tombstones a write would prune.
   * @param now - Current epoch milliseconds.
   * @returns Procedure with the bound, or a failure when unreadable.
   */
  public expiredIssuedAt(now: number = Date.now()): Procedure<number> {
    const loaded = this.load(now);
    return loaded.success ? succeed(loaded.data.expiredBound) : loaded;
  }

  /**
   * Returns the epoch marker written into the file.
   * @param now - Current epoch milliseconds.
   * @returns Procedure with the marker, or a failure when missing/damaged.
   */
  public marker(now: number = Date.now()): Procedure<number> {
    const loaded = this.load(now);
    if (!loaded.success) return loaded;
    if (loaded.data.marker === false) {
      return fail('Session revocation store has no epoch marker', { status: 'stale' });
    }
    return succeed(loaded.data.marker);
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
   * @param timing - The cookie's issue time and the current time.
   * @param timing.iat - The cookie's issue time.
   * @param timing.now - Current epoch milliseconds.
   * @returns Procedure success, or a failure when the store cannot be written.
   */
  public revoke(
    jti: string, expiresAt: number,
    timing: { iat: number; now?: number },
  ): Procedure<{ revoked: true }> {
    const { iat, now = Date.now() } = timing;
    if (!Number.isFinite(iat) || iat < 0) return fail('Invalid session issue time');
    const loaded = this.load(now);
    if (!loaded.success) return fail('Session revocation store is unavailable');
    if (loaded.data.marker === false) return fail('Session revocation store is stale');
    const kept = prune(loaded.data.entries, now).filter((entry) => entry.jti !== jti);
    const entries = [...kept, { jti, expiresAt, iat }];
    const committed = this._store.commit({
      records: { [REVOKED_RECORD]: entries, [EPOCH_RECORD]: loaded.data.marker },
      shouldQuarantine: false,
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
    return parseStored(snapshot.data, now);
  }
}

/**
 * Parses and validates a readable revocation snapshot.
 * @param snapshot - The store's snapshot.
 * @param now - Current epoch milliseconds.
 * @returns The loaded state, or a failure naming stale/damaged.
 */
function parseStored(snapshot: IStoreSnapshot, now: number): Procedure<ILoadedRevocations> {
  const records = snapshot.records;
  const entries = toEntries(records[REVOKED_RECORD]);
  const marker = toMarker(records[EPOCH_RECORD]);
  const bootstrap = records[BOOTSTRAP_RECORD];
  if (snapshot.state !== 'healthy' || entries === false) {
    return fail('Session revocation store is damaged', { status: 'damaged' });
  }
  if (marker === false) {
    return fail('Session revocation store has no epoch marker', { status: 'stale' });
  }
  if (!isIntactRecords(records, bootstrap)) {
    return fail('Session revocation store is damaged', { status: 'damaged' });
  }
  return succeed({
    entries: prune(entries, now), marker, isBootstrap: bootstrap === true,
    expiredBound: expiredBound(entries, now),
  });
}