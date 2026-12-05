/**
 * Durable logout revocation list. A revoked cookie `jti` stays here until the
 * cookie's own expiry, so a copied cookie cannot be replayed after logout even
 * across a restart. The store is initialized at portal boot; absence after
 * that is damage, never an empty list.
 */
import { dirname } from 'node:path';

import type { IFileSystem } from '../Storage/FileSystemPort.js';
import SecureJsonStore from '../Storage/SecureJsonStore.js';
import type { ISweepReport } from '../Storage/StoreTypes.js';
import type { Procedure } from '../Types/Index.js';
import { fail, succeed } from '../Types/ProcedureHelpers.js';
import {
  BOOTSTRAP_RECORD, EPOCH_RECORD,   type IExpiredBound, type ILoadedRevocations,
parseStored, prune, REVOKED_RECORD,
} from './SessionRevocationRecords.js';

/** Persists revoked session identifiers on the portal volume. */
export default class SessionRevocationStore {
  private readonly _store: SecureJsonStore;

  private readonly _fileSystem: IFileSystem;

  private readonly _directory: string;

  /**
   * Binds the store to one path on one filesystem.
   * @param fileSystem - Injected filesystem access.
   * @param filePath - Absolute path of the session-revocations JSON file.
   */
  constructor(fileSystem: IFileSystem, filePath: string) {
    this._fileSystem = fileSystem;
    this._directory = dirname(filePath);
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
    if (loaded.success) return this.durable({ initialized: true as const });
    if (loaded.status !== 'absent') {
      return fail(loaded.message, { status: loaded.status });
    }
    if (expectedEpoch !== undefined) {
      return fail('Session revocation store is missing after initialization', { status: 'missing' });
    }
    const created = this._store.commitNew({ [REVOKED_RECORD]: [], [EPOCH_RECORD]: now });
    if (created.success) return this.durable({ initialized: true as const });
    const retry = this.load(now);
    if (retry.success) return this.durable({ initialized: true as const });
    return fail('Could not initialize the session revocation store');
  }

  /**
   * Creates a revocation file marked as an incomplete first deployment.
   * @param now - Current epoch milliseconds.
   * @returns Procedure success when the file is present and readable.
   */
  public initializeBootstrap(now: number = Date.now()): Procedure<{ initialized: true }> {
    const loaded = this.load(now);
    if (loaded.success) return this.durable({ initialized: true as const });
    if (loaded.status !== 'absent') {
      return fail(loaded.message, { status: loaded.status });
    }
    const records = { [REVOKED_RECORD]: [], [EPOCH_RECORD]: now, [BOOTSTRAP_RECORD]: true };
    const created = this._store.commitNew(records);
    if (created.success) return this.durable({ initialized: true as const });
    const retry = this.load(now);
    if (retry.success) return this.durable({ initialized: true as const });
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
    if (!loaded.data.isBootstrap) return this.durable({ initialized: true as const });
    const committed = this._store.commit({
      records: { [REVOKED_RECORD]: loaded.data.allEntries, [EPOCH_RECORD]: loaded.data.marker },
      shouldQuarantine: false,
    });
    if (!committed.success) return fail('Could not complete the session revocation store');
    return this.durable({ initialized: true as const });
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
      const issuedAt = entry.iat;
      if (issuedAt > latest) latest = issuedAt;
    }
    return succeed(latest);
  }

  /**
   * Returns the newest issue time among tombstones a write would prune.
   * @param now - Current epoch milliseconds.
   * @returns Procedure with the bound, or a failure when unreadable.
   */
  public expiredIssuedAt(now: number = Date.now()): Procedure<IExpiredBound> {
    const loaded = this.load(now);
    return loaded.success ? succeed(loaded.data.expiredBound) : loaded;
  }

  /**
   * Returns every readable marker and listed bound, with completeness.
   * @param now - Current epoch milliseconds.
   * @returns The readable bounds and whether all three were read.
   */
  public bounds(now: number = Date.now()): { bounds: number[]; complete: boolean } {
    const bounds: number[] = [];
    const marker = this.marker(now);
    if (marker.success) bounds.push(marker.data);
    const live = this.latestIssuedAt(now);
    if (live.success) bounds.push(live.data);
    const expired = this.expiredIssuedAt(now);
    if (expired.success) bounds.push(expired.data.bound);
    return { bounds, complete: bounds.length === 3 };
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
    if (!committed.success) return fail('Could not save the session revocation');
    return this.durable({ revoked: true as const });
  }

  /**
   * Deletes staged files a killed write left beside the file.
   * @returns How many were removed, or why the directory could not be read.
   */
  public sweepStagedLeftovers(): Procedure<ISweepReport> {
    return this._store.sweepStagedLeftovers();
  }


  /**
   * Confirms the directory is durable before acknowledging state.
   * @param value - Result to return when the flush succeeds.
   * @returns Procedure with the value, or a sync failure.
   */
  private durable<T>(value: T): Procedure<T> {
    const synced = this.syncDirectory();
    return synced.success ? succeed(value) : fail('Could not sync the session revocation store');
  }

  /**
   * Flushes the directory that names the revocation file.
   * @returns Confirmation, or the filesystem failure.
   */
  private syncDirectory(): Procedure<{ readonly synced: true }> {
    return this._fileSystem.syncDirectory(this._directory);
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
