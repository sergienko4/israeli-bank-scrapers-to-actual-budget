/**
 * Durable session epoch. A cookie is accepted only when its `iat` is not older
 * than this value. The store also records the newest issue time of a revoked
 * cookie, so a damaged revocation list cannot revive it after recovery. The
 * value is initialized once and preserved across restarts; deleting the
 * revocation file never resets it, and a missing epoch after deployment is
 * treated as damage rather than a first start. A file missing either the epoch
 * or the revoked bound is damage, never a legacy zero.
 */
import { dirname } from 'node:path';

import type { IFileSystem } from '../Storage/FileSystemPort.js';
import SecureJsonStore from '../Storage/SecureJsonStore.js';
import type { IStoreSnapshot, ISweepReport } from '../Storage/StoreTypes.js';
import type { Procedure } from '../Types/Index.js';
import { fail, succeed } from '../Types/ProcedureHelpers.js';

/** Record key holding the epoch. */
const EPOCH_RECORD = 'epoch';

/** Record key holding the newest revoked issue time. */
const REVOKED_THROUGH_RECORD = 'revokedThrough';

/** The epoch as read, and whether the file holds only what this store writes. */
interface ILoadedEpoch {
  readonly epoch: number;
  readonly revokedThrough: number;
}

/**
 * Parses a stored epoch-like value.
 * @param value - The stored record.
 * @returns The value, or false when it is not a finite non-negative number.
 */
function toEpoch(value: unknown): number | false {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : false;
}

/**
 * Parses the stored revoked issue-time bound.
 * @param records - The store's records.
 * @returns The bound (0 when absent), or false when present and invalid.
 */
function toRevokedThrough(records: Readonly<Record<string, unknown>>): number | false {
  return toEpoch(records[REVOKED_THROUGH_RECORD]);
}

/**
 * Reports whether a snapshot holds exactly what this store writes.
 * @param snapshot - The store's snapshot.
 * @returns True when the file is absent, or holds only valid fields.
 */
function isIntactSnapshot(snapshot: IStoreSnapshot): boolean {
  if (snapshot.state !== 'healthy') return snapshot.state === 'absent';
  const keys = Object.keys(snapshot.records);
  return keys.every((key) => key === EPOCH_RECORD || key === REVOKED_THROUGH_RECORD)
    && toEpoch(snapshot.records[EPOCH_RECORD]) !== false
    && toRevokedThrough(snapshot.records) !== false;
}

/** Persists the session epoch on the portal volume. */
export default class SessionEpochStore {
  private readonly _store: SecureJsonStore;

  private readonly _fileSystem: IFileSystem;

  private readonly _directory: string;

  /**
   * Binds the store to one path on one filesystem.
   * @param fileSystem - Injected filesystem access.
   * @param filePath - Absolute path of the session-epoch JSON file.
   */
  constructor(fileSystem: IFileSystem, filePath: string) {
    this._fileSystem = fileSystem;
    this._directory = dirname(filePath);
    this._store = new SecureJsonStore(fileSystem, filePath);
  }

  /**
   * Reads the epoch, creating it on first use.
   * @param now - Current epoch milliseconds, used for first initialization.
   * @param minimum - Lower bound for a newly created epoch (e.g. a revocation marker).
   * @param revokedThrough - Newest revoked issue time to record with a new epoch.
   * @returns Procedure with the epoch and whether this call created the file.
   */
  public initialize(
    now: number = Date.now(), minimum = 0, revokedThrough = 0,
  ): Procedure<{ epoch: number; created: boolean }> {
    const loaded = this.load();
    if (!loaded.success) return loaded;
    if (loaded.data.epoch >= 0) {
      return succeed({ epoch: loaded.data.epoch, created: false });
    }
    const bound = Math.max(loaded.data.revokedThrough, revokedThrough);
    return this.create(now, minimum, bound);
  }

  /**
   * Reports whether a persisted, valid epoch exists without creating one.
   * @returns Procedure with true when the epoch file is present and valid.
   */
  public exists(): Procedure<boolean> {
    const snapshot = this._store.read();
    if (!snapshot.success) return snapshot;
    if (snapshot.data.state === 'absent') return succeed(false);
    if (snapshot.data.state !== 'healthy' || !isIntactSnapshot(snapshot.data)) {
      return fail('Session epoch store is damaged');
    }
    return succeed(true);
  }

  /**
   * Returns the persisted epoch without creating one.
   * @returns Procedure with the epoch, or a failure when missing/damaged.
   */
  public current(): Procedure<number> {
    const loaded = this.load();
    if (!loaded.success) return loaded;
    if (loaded.data.epoch < 0) return fail('Session epoch store is missing');
    return succeed(loaded.data.epoch);
  }

  /**
   * Returns the newest issue time of a revoked cookie.
   * @returns Procedure with the bound, or a failure when missing/damaged.
   */
  public revokedThrough(): Procedure<number> {
    const loaded = this.load();
    if (!loaded.success) return loaded;
    if (loaded.data.epoch < 0) return fail('Session epoch store is missing');
    return succeed(loaded.data.revokedThrough);
  }

  /**
   * Advances the epoch so every session issued before `now` is rejected.
   * @param now - Current epoch milliseconds.
   * @param revokedThrough - Newest revoked issue time to record.
   * @returns Procedure with the new epoch, or a failure when the store is damaged.
   */
  public bump(now: number = Date.now(), revokedThrough = 0): Procedure<number> {
    const loaded = this.load();
    if (!loaded.success) return loaded;
    if (loaded.data.epoch < 0) return fail('Session epoch store is missing');
    const next = Math.max(now, loaded.data.epoch + 1);
    const bound = Math.max(loaded.data.revokedThrough, revokedThrough);
    return this.commit(next, bound);
  }

  /**
   * Raises the epoch and bound without lowering either value.
   * @param minimumEpoch - Epoch the store must be at least.
   * @param revokedThrough - Newest revoked issue time to record.
   * @returns Procedure with the resulting epoch, or a failure.
   */
  public reconcile(minimumEpoch: number, revokedThrough: number): Procedure<number> {
    const loaded = this.load();
    if (!loaded.success) return loaded;
    if (loaded.data.epoch < 0) return fail('Session epoch store is missing');
    const next = Math.max(loaded.data.epoch, minimumEpoch);
    const bound = Math.max(loaded.data.revokedThrough, revokedThrough);
    if (next === loaded.data.epoch && bound === loaded.data.revokedThrough) {
      return succeed(next);
    }
    return this.commit(next, bound);
  }

  /**
   * Records a revoked cookie's issue time without changing the epoch.
   * @param iat - Issue time of the revoked cookie.
   * @returns Procedure with the resulting bound, or a failure.
   */
  public noteRevoked(iat: number): Procedure<number> {
    if (toEpoch(iat) === false) return fail('Invalid session issue time');
    const loaded = this.load();
    if (!loaded.success) return loaded;
    if (loaded.data.epoch < 0) return fail('Session epoch store is missing');
    if (iat <= loaded.data.revokedThrough) return succeed(loaded.data.revokedThrough);
    const committed = this.commit(loaded.data.epoch, iat);
    return committed.success ? succeed(iat) : committed;
  }

  /**
   * Deletes staged files a killed write left beside the file.
   * @returns How many were removed, or why the directory could not be read.
   */
  public sweepStagedLeftovers(): Procedure<ISweepReport> {
    return this._store.sweepStagedLeftovers();
  }

  /**
   * Publishes the first epoch file.
   * @param now - Current epoch milliseconds.
   * @param minimum - Lower bound for the initial epoch.
   * @param revokedThrough - Newest revoked issue time to record.
   * @returns Procedure with the created epoch, or a failure.
   */
  private create(
    now: number, minimum: number, revokedThrough: number,
  ): Procedure<{ epoch: number; created: boolean }> {
    const initial = Math.max(now, minimum);
    if (toEpoch(initial) === false || toEpoch(revokedThrough) === false) {
      return fail('Invalid session epoch value');
    }
    const created = this._store.commitNew({
      [EPOCH_RECORD]: initial, [REVOKED_THROUGH_RECORD]: revokedThrough,
    });
    if (created.success) return this.created(initial);
    const retry = this.load();
    if (!retry.success || retry.data.epoch < 0) {
      return fail('Could not initialize the session epoch store');
    }
    return succeed({ epoch: retry.data.epoch, created: false });
  }

  /**
   * Writes the epoch and bound.
   * @param epoch - Epoch to persist.
   * @param revokedThrough - Revoked issue-time bound to persist.
   * @returns Procedure with the epoch, or the commit failure.
   */
  private commit(epoch: number, revokedThrough: number): Procedure<number> {
    if (toEpoch(epoch) === false || toEpoch(revokedThrough) === false) {
      return fail('Invalid session epoch value');
    }
    const committed = this._store.commit({
      records: { [EPOCH_RECORD]: epoch, [REVOKED_THROUGH_RECORD]: revokedThrough },
      shouldQuarantine: false,
    });
    if (!committed.success) return committed;
    const synced = this.syncDirectory();
    return synced.success ? succeed(epoch) : fail('Could not sync the session epoch store');
  }

  /**
   * Confirms a newly created epoch is durable.
   * @param epoch - Epoch that was just created.
   * @returns Procedure with the created epoch, or a sync failure.
   */
  private created(epoch: number): Procedure<{ epoch: number; created: boolean }> {
    const synced = this.syncDirectory();
    return synced.success
      ? succeed({ epoch, created: true })
      : fail('Could not sync the session epoch store');
  }

  /**
   * Flushes the directory that names the epoch file.
   * @returns Confirmation, or the filesystem failure.
   */
  private syncDirectory(): Procedure<{ readonly synced: true }> {
    return this._fileSystem.syncDirectory(this._directory);
  }

  /**
   * Reads the epoch once.
   * @returns The epoch, bound and intactness, or a failure.
   */
  private load(): Procedure<ILoadedEpoch> {
    const snapshot = this._store.read();
    if (!snapshot.success) return snapshot;
    if (snapshot.data.state === 'absent') {
      return succeed({ epoch: -1, revokedThrough: 0 });
    }
    const epoch = toEpoch(snapshot.data.records[EPOCH_RECORD]);
    const revokedThrough = toRevokedThrough(snapshot.data.records);
    if (snapshot.data.state !== 'healthy' || epoch === false || revokedThrough === false
      || !isIntactSnapshot(snapshot.data)) {
      return fail('Session epoch store is damaged');
    }
    return succeed({ epoch, revokedThrough });
  }
}
