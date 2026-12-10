/**
 * The file the app refresh tokens live in.
 *
 * <p>It sits on {@link SecureJsonStore}: it is owner-only, a write replaces it
 * whole, and a file holding anything the store would not write back (see
 * {@link loadTokens}) is moved aside on the next write instead of being
 * overwritten. The tokens are stored as one `tokens` record; a bare list an
 * older release wrote is read as that record and written back in the records
 * form.
 */

import StorageError from '../Errors/StorageError.js';
import type { IFileSystem } from '../Storage/FileSystemPort.js';
import SecureJsonStore from '../Storage/SecureJsonStore.js';
import type { ISweepReport } from '../Storage/StoreTypes.js';
import type { Procedure } from '../Types/Index.js';
import { fail, succeed } from '../Types/Index.js';
import type { IAppTokenRecord, ILoadedTokens } from './AppTokenRecords.js';
import loadTokens, { TOKENS_RECORD } from './AppTokenRecords.js';

/** Reads and replaces the app-tokens file. */
export default class AppTokenFile {
  private readonly _store: SecureJsonStore;

  /**
   * Binds the file to one path on one filesystem.
   * @param fileSystem - Injected filesystem access.
   * @param filePath - Absolute path of the app-tokens JSON file.
   */
  constructor(fileSystem: IFileSystem, filePath: string) {
    this._store = new SecureJsonStore(fileSystem, filePath, { legacyList: TOKENS_RECORD });
  }

  /**
   * Reads the file once: the records, and whether it holds only what the store writes.
   * @returns The loaded records, or why the file could not be assessed.
   */
  public load(): Procedure<ILoadedTokens> {
    const snapshot = this._store.read();
    if (!snapshot.success) return snapshot;
    const loaded = loadTokens(snapshot.data);
    return succeed(loaded);
  }

  /**
   * Reads the file for a check that must fail closed: a damaged or stripped
   * file, or one holding anything the store would not write back, is a
   * failure rather than a file without tokens.
   * @returns The loaded records, or why they cannot be trusted.
   */
  public loadIntact(): Procedure<ILoadedTokens> {
    const loaded = this.load();
    if (!loaded.success) return loaded;
    if (!loaded.data.isIntact) return fail('App token store is damaged');
    return loaded;
  }

  /**
   * Reads the file before a write, refusing to write over one it cannot read.
   * @returns The loaded records.
   * @throws StorageError when the file cannot be assessed.
   */
  public loadForWrite(): ILoadedTokens {
    const loaded = this.load();
    if (!loaded.success) {
      throw new StorageError(`Could not read the app tokens before saving: ${loaded.message}`);
    }
    return loaded.data;
  }

  /**
   * Replaces the file with the given records.
   * @param records - The full record list to persist.
   * @param isIntact - Whether the file being replaced held only what the store writes.
   * @throws StorageError when the new file cannot be saved.
   */
  public save(records: IAppTokenRecord[], isIntact: boolean): void {
    const request = { records: { [TOKENS_RECORD]: records }, shouldQuarantine: !isIntact };
    const committed = this._store.commit(request);
    if (!committed.success) {
      throw new StorageError(`Could not save the app tokens: ${committed.message}`);
    }
  }

  /**
   * Deletes staged files a killed write left beside the file.
   * @returns How many were removed, or why the directory could not be read.
   */
  public sweepStagedLeftovers(): Procedure<ISweepReport> {
    return this._store.sweepStagedLeftovers();
  }
}
