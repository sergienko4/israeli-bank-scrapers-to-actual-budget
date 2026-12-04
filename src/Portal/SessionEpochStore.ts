/**
 * Durable session epoch. A cookie is accepted only when its `iat` is not older
 * than this value. The value is initialized once and preserved across
 * restarts; deleting the revocation file never resets it, so a repaired
 * revocation store cannot revive old sessions.
 */
import type { IFileSystem } from '../Storage/FileSystemPort.js';
import SecureJsonStore from '../Storage/SecureJsonStore.js';
import type { IStoreSnapshot, ISweepReport } from '../Storage/StoreTypes.js';
import type { Procedure } from '../Types/Index.js';
import { fail, succeed } from '../Types/ProcedureHelpers.js';

/** Record key holding the epoch. */
const EPOCH_RECORD = 'epoch';

/** The epoch as read, and whether the file holds only what this store writes. */
interface ILoadedEpoch {
  readonly epoch: number;
  readonly isIntact: boolean;
}

/**
 * Parses a stored epoch.
 * @param value - The stored `epoch` record.
 * @returns The epoch, or false when it is not a finite non-negative number.
 */
function toEpoch(value: unknown): number | false {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : false;
}

/**
 * Reports whether a snapshot holds exactly what this store writes.
 * @param snapshot - The store's snapshot.
 * @returns True when the file is absent, or holds only a valid epoch.
 */
function isIntactSnapshot(snapshot: IStoreSnapshot): boolean {
  if (snapshot.state !== 'healthy') return snapshot.state === 'absent';
  return Object.keys(snapshot.records).length === 1
    && toEpoch(snapshot.records[EPOCH_RECORD]) !== false;
}

/** Persists the session epoch on the portal volume. */
export default class SessionEpochStore {
  private readonly _store: SecureJsonStore;

  /**
   * Binds the store to one path on one filesystem.
   * @param fileSystem - Injected filesystem access.
   * @param filePath - Absolute path of the session-epoch JSON file.
   */
  constructor(fileSystem: IFileSystem, filePath: string) {
    this._store = new SecureJsonStore(fileSystem, filePath);
  }

  /**
   * Reads the epoch, creating it on first use.
   * @param now - Current epoch milliseconds, used for first initialization.
   * @param minimum - Lower bound for a newly created epoch (e.g. a surviving revocation marker).
   * @returns Procedure with the epoch and whether this call created the file.
   */
  public initialize(
    now: number = Date.now(), minimum = 0,
  ): Procedure<{ epoch: number; created: boolean }> {
    const loaded = this.load();
    if (!loaded.success) return loaded;
    if (loaded.data.isIntact && loaded.data.epoch >= 0) {
      return succeed({ epoch: loaded.data.epoch, created: false });
    }
    const initial = Math.max(now, minimum);
    const created = this._store.commitNew({ [EPOCH_RECORD]: initial });
    if (created.success) return succeed({ epoch: initial, created: true });
    const retry = this.load();
    if (!retry.success || retry.data.epoch < 0) {
      return fail('Could not initialize the session epoch store');
    }
    return succeed({ epoch: retry.data.epoch, created: false });
  }

  /**
   * Reports whether a persisted, valid epoch exists without creating one.
   * @returns Procedure with true when the epoch file is present and valid.
   */
  public exists(): Procedure<boolean> {
    const snapshot = this._store.read();
    if (!snapshot.success) return snapshot;
    if (snapshot.data.state === 'absent') return succeed(false);
    const epoch = toEpoch(snapshot.data.records[EPOCH_RECORD]);
    if (snapshot.data.state !== 'healthy' || epoch === false) {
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
   * Advances the epoch so every session issued before `now` is rejected.
   * @param now - Current epoch milliseconds.
   * @returns Procedure with the new epoch, or a failure when the store is damaged.
   */
  public bump(now: number = Date.now()): Procedure<number> {
    const current = this.current();
    if (!current.success) return current;
    const next = Math.max(now, current.data + 1);
    const committed = this._store.commit({
      records: { [EPOCH_RECORD]: next }, shouldQuarantine: false,
    });
    return committed.success ? succeed(next) : committed;
  }

  /**
   * Deletes staged files a killed write left beside the file.
   * @returns How many were removed, or why the directory could not be read.
   */
  public sweepStagedLeftovers(): Procedure<ISweepReport> {
    return this._store.sweepStagedLeftovers();
  }

  /**
   * Reads the epoch once.
   * @returns The epoch and whether the snapshot is intact, or a failure.
   */
  private load(): Procedure<ILoadedEpoch> {
    const snapshot = this._store.read();
    if (!snapshot.success) return snapshot;
    if (snapshot.data.state === 'absent') return succeed({ epoch: -1, isIntact: true });
    const epoch = toEpoch(snapshot.data.records[EPOCH_RECORD]);
    if (snapshot.data.state !== 'healthy' || epoch === false) {
      return fail('Session epoch store is damaged');
    }
    return succeed({ epoch, isIntact: isIntactSnapshot(snapshot.data) });
  }
}
