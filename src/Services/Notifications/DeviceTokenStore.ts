/**
 * File-backed registry of Expo push devices. The portal records each device
 * as it registers, with the app sign-in and the portal credentials it
 * registered under; the importer's Expo push notifier reads the tokens to
 * broadcast import results. A token is registered once, and registering it
 * again replaces its registration. The registrations are stored as one
 * `tokens` record, in the shape {@link loadDevices} accepts.
 *
 * <p>The file sits on {@link SecureJsonStore}: it is owner-only, a write
 * replaces it whole, and a file holding anything this store would not write
 * back is moved aside on the next write instead of being overwritten. A bare
 * token an older release wrote, in a list or in the `tokens` record, is read
 * as a registration bound to nothing and written back in the records form.
 */
import StorageError from '../../Errors/StorageError.js';
import type { IFileSystem } from '../../Storage/FileSystemPort.js';
import SecureJsonStore from '../../Storage/SecureJsonStore.js';
import type { ISweepReport } from '../../Storage/StoreTypes.js';
import type { Procedure } from '../../Types/Index.js';
import { succeed } from '../../Types/ProcedureHelpers.js';
import type { IDeviceRecord, ILoadedDevices } from './DeviceTokenRecords.js';
import loadDevices, { listDamage, TOKENS_RECORD } from './DeviceTokenRecords.js';

/** Persists Expo push device registrations to a JSON file on a shared volume. */
export default class DeviceTokenStore {
  private readonly _store: SecureJsonStore;

  /**
   * Binds the store to one path on one filesystem.
   * @param fileSystem - Injected filesystem access.
   * @param filePath - Absolute path of the device-tokens JSON file.
   */
  constructor(fileSystem: IFileSystem, filePath: string) {
    this._store = new SecureJsonStore(fileSystem, filePath, { legacyList: TOKENS_RECORD });
  }

  /**
   * Lists the registered push tokens.
   * @returns The stored tokens, or an empty array when absent or unreadable.
   */
  public list(): string[] {
    return this.listRecords().map((record) => record.token);
  }

  /**
   * Lists the registrations.
   * @returns The stored registrations, or none when absent or unreadable.
   */
  public listRecords(): IDeviceRecord[] {
    const loaded = this.load();
    return loaded.success ? loaded.data.records : [];
  }

  /**
   * Lists the registrations for a caller that must not show an unreadable or
   * damaged file as an empty one.
   * @returns The stored registrations, or none when the file is absent.
   * @throws StorageError when the file cannot be read or is damaged.
   */
  public readRecords(): IDeviceRecord[] {
    return this.loadReadable().records;
  }

  /**
   * Registers a device, replacing any earlier registration of its token.
   * @param record - The registration to store.
   * @throws StorageError when the current file cannot be read or the new one saved.
   */
  public add(record: IDeviceRecord): void {
    const loaded = this.loadForWrite();
    const others = loaded.records.filter((existing) => existing.token !== record.token);
    this.save([...others, record], loaded.isIntact);
  }

  /**
   * Unregisters a token.
   * @param token - The Expo push token to remove.
   * @throws StorageError when the current file cannot be read or the new one saved.
   */
  public remove(token: string): void {
    const loaded = this.loadForWrite();
    const remaining = loaded.records.filter((existing) => existing.token !== token);
    this.save(remaining, loaded.isIntact);
  }

  /**
   * Unregisters every device a predicate selects, writing only when one is.
   * @param shouldRemove - Selects the registrations to remove.
   * @returns How many registrations were removed.
   * @throws StorageError when the current file cannot be read or the new one saved.
   */
  public removeWhere(shouldRemove: (record: IDeviceRecord) => boolean): number {
    const loaded = this.loadForWrite();
    return this.removeFrom(loaded, shouldRemove);
  }

  /**
   * Unregisters every device a predicate selects, for a caller that must not
   * take a damaged file for one without the device.
   * @param shouldRemove - Selects the registrations to remove.
   * @returns How many registrations were removed.
   * @throws StorageError when the current file cannot be read, is damaged, or the new one cannot be saved.
   */
  public removeListedWhere(shouldRemove: (record: IDeviceRecord) => boolean): number {
    const loaded = this.loadReadable();
    return this.removeFrom(loaded, shouldRemove);
  }

  /**
   * Deletes staged files a killed write left beside the file.
   * @returns How many were removed, or why the directory could not be read.
   */
  public sweepStagedLeftovers(): Procedure<ISweepReport> {
    return this._store.sweepStagedLeftovers();
  }

  /**
   * Reads the file once: the registrations, and whether it holds only what this store writes.
   * @returns The loaded registrations, or why the file could not be assessed.
   */
  private load(): Procedure<ILoadedDevices> {
    const snapshot = this._store.read();
    if (!snapshot.success) return snapshot;
    const loaded = loadDevices(snapshot.data);
    return succeed(loaded);
  }

  /**
   * Reads the file before a write, refusing to write over one it cannot read.
   * @returns The loaded registrations.
   * @throws StorageError when the file cannot be assessed.
   */
  private loadForWrite(): ILoadedDevices {
    const loaded = this.load();
    if (!loaded.success) {
      throw new StorageError(`Could not read the device tokens before saving: ${loaded.message}`);
    }
    return loaded.data;
  }

  /**
   * Reads the file for a caller that shows or acts on what it holds. A damaged
   * file, or one whose tokens entry is not a list, reads as holding nothing,
   * so it is refused rather than taken for an empty one.
   * @returns The loaded registrations, or none when the file is absent.
   * @throws StorageError when the file cannot be read or is damaged.
   */
  private loadReadable(): ILoadedDevices {
    const snapshot = this._store.read();
    if (!snapshot.success) {
      throw new StorageError(`Could not read the device tokens: ${snapshot.message}`);
    }
    const damage = listDamage(snapshot.data);
    if (damage !== '') throw new StorageError(`The device tokens file is damaged: ${damage}`);
    return loadDevices(snapshot.data);
  }

  /**
   * Removes the registrations a predicate selects from a loaded file, writing only when one is.
   * @param loaded - The registrations read from the file, and whether it is intact.
   * @param shouldRemove - Selects the registrations to remove.
   * @returns How many registrations were removed.
   * @throws StorageError when the new file cannot be saved.
   */
  private removeFrom(
    loaded: ILoadedDevices, shouldRemove: (record: IDeviceRecord) => boolean,
  ): number {
    const remaining = loaded.records.filter((record) => !shouldRemove(record));
    const removedCount = loaded.records.length - remaining.length;
    if (removedCount > 0) this.save(remaining, loaded.isIntact);
    return removedCount;
  }

  /**
   * Replaces the file with the given registrations.
   * @param records - The full registration list to persist.
   * @param isIntact - Whether the file being replaced held only what this store writes.
   * @throws StorageError when the new file cannot be saved.
   */
  private save(records: IDeviceRecord[], isIntact: boolean): void {
    const request = { records: { [TOKENS_RECORD]: records }, shouldQuarantine: !isIntact };
    const committed = this._store.commit(request);
    if (!committed.success) {
      throw new StorageError(`Could not save the device tokens: ${committed.message}`);
    }
  }
}
