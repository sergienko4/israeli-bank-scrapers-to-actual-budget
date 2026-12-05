/**
 * Durable session epoch. A cookie is accepted only when its `iat` is not older
 * than this value. The store also records the newest issue time of a revoked
 * cookie, so a damaged revocation list cannot revive it after recovery, and the
 * newest issue time reserved for a token, so sessions minted while the clock is
 * behind the epoch still get distinct stamps. The epoch value is initialized
 * once and preserved across restarts; deleting the revocation file never resets
 * it, and a missing epoch after deployment is treated as damage rather than a
 * first start. A file missing either the epoch or the revoked bound is damage,
 * never a legacy zero.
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

/** Record key holding the newest issue time reserved for a token. */
const ISSUED_THROUGH_RECORD = 'issuedThrough';

/** The epoch as read, and whether the file holds only what this store writes. */
interface ILoadedEpoch {
  readonly epoch: number;
  readonly revokedThrough: number;
  readonly issuedThrough: number;
}

/**
 * Parses a stored epoch-like value.
 * @param value - The stored record.
 * @returns The value, or false when it is not a safe non-negative integer.
 */
function toEpoch(value: unknown): number | false {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : false;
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
 * Parses the newest reserved issue time.
 * @param records - The store's records.
 * @returns The reserved stamp (0 when absent), or false when present and invalid.
 */
function toIssuedThrough(records: Readonly<Record<string, unknown>>): number | false {
  return records[ISSUED_THROUGH_RECORD] === undefined
    ? 0
    : toEpoch(records[ISSUED_THROUGH_RECORD]);
}

/**
 * Reports whether a snapshot holds exactly what this store writes.
 * @param snapshot - The store's snapshot.
 * @returns True when the file is absent, or holds only valid fields.
 */
function isIntactSnapshot(snapshot: IStoreSnapshot): boolean {
  if (snapshot.state !== 'healthy') return snapshot.state === 'absent';
  const keys = Object.keys(snapshot.records);
  return keys.every((key) => key === EPOCH_RECORD || key === REVOKED_THROUGH_RECORD
      || key === ISSUED_THROUGH_RECORD)
    && toEpoch(snapshot.records[EPOCH_RECORD]) !== false
    && toRevokedThrough(snapshot.records) !== false
    && toIssuedThrough(snapshot.records) !== false;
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
      return this.durable({ epoch: loaded.data.epoch, created: false });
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
   * Reserves a unique issue time for a new token.
   *
   * <p>The stamp is strictly greater than both the epoch and the last reserved
   * stamp, so two tokens issued while the clock is behind the epoch can never
   * share an issue time. Logging out one expired token then cannot revoke the
   * other through the epoch cutoff.
   * @param now - Current wall-clock milliseconds.
   * @returns Procedure with the reserved stamp, or a failure when unusable.
   */
  public reserveIssueTime(now: number = Date.now()): Procedure<number> {
    const loaded = this.load();
    if (!loaded.success) return loaded;
    if (loaded.data.epoch < 0) return fail('Session epoch store is missing');
    const reserved = loaded.data.issuedThrough;
    if (!Number.isSafeInteger(reserved)) return fail('Invalid session epoch value');
    const next = Math.max(now, loaded.data.epoch + 1, reserved + 1);
    if (!Number.isSafeInteger(next)) return fail('Invalid session epoch value');
    const committed = this.commit(
      loaded.data.epoch, loaded.data.revokedThrough, next,
    );
    return committed.success ? succeed(next) : committed;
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
    return this.commit(next, bound, loaded.data.issuedThrough);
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
      return this.durable(next);
    }
    return this.commit(next, bound, loaded.data.issuedThrough);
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
    if (iat <= loaded.data.revokedThrough) return this.durable(loaded.data.revokedThrough);
    const committed = this.commit(
      loaded.data.epoch, iat, loaded.data.issuedThrough,
    );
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
      [EPOCH_RECORD]: initial,
      [REVOKED_THROUGH_RECORD]: revokedThrough,
    });
    if (created.success) return this.durable({ epoch: initial, created: true });
    const retry = this.load();
    if (!retry.success || retry.data.epoch < 0) {
      return fail('Could not initialize the session epoch store');
    }
    return this.durable({ epoch: retry.data.epoch, created: false });
  }

  /**
   * Writes the epoch, bound and reserved issuance stamp.
   * @param epoch - Epoch to persist.
   * @param revokedThrough - Revoked issue-time bound to persist.
   * @param issuedThrough - Newest reserved issue time to persist.
   * @returns Procedure with the epoch, or the commit failure.
   */
  private commit(
    epoch: number, revokedThrough: number, issuedThrough: number,
  ): Procedure<number> {
    if (toEpoch(epoch) === false || toEpoch(revokedThrough) === false
      || toEpoch(issuedThrough) === false) {
      return fail('Invalid session epoch value');
    }
    const committed = this._store.commit({
      records: {
        [EPOCH_RECORD]: epoch,
        [REVOKED_THROUGH_RECORD]: revokedThrough,
        ...(issuedThrough > 0 ? { [ISSUED_THROUGH_RECORD]: issuedThrough } : {}),
      },
      shouldQuarantine: false,
    });
    if (!committed.success) return committed;
    return this.durable(epoch);
  }

  /**
   * Confirms the directory is durable before acknowledging state.
   * @param value - Result to return when the flush succeeds.
   * @returns Procedure with the value, or a sync failure.
   */
  private durable<T>(value: T): Procedure<T> {
    const synced = this.syncDirectory();
    return synced.success ? succeed(value) : fail('Could not sync the session epoch store');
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
      return succeed({ epoch: -1, revokedThrough: 0, issuedThrough: 0 });
    }
    const epoch = toEpoch(snapshot.data.records[EPOCH_RECORD]);
    const revokedThrough = toRevokedThrough(snapshot.data.records);
    const issuedThrough = toIssuedThrough(snapshot.data.records);
    if (snapshot.data.state !== 'healthy' || epoch === false || revokedThrough === false
      || issuedThrough === false || !isIntactSnapshot(snapshot.data)) {
      return fail('Session epoch store is damaged');
    }
    return succeed({ epoch, revokedThrough, issuedThrough });
  }
}
