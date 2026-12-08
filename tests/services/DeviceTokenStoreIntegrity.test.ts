/**
 * How {@link DeviceTokenStore} keeps its file safe on the shared volume.
 *
 * <p>The store sits on {@link SecureJsonStore}: the file is owner-only and
 * holds one `tokens` record of registrations. A bare token an older release
 * wrote, in a list or in that record, is read as a registration bound to no
 * sign-in and written back in the records form, and a file holding anything
 * this store would not write back is moved aside on the next write.
 */

import { describe, expect, it } from 'vitest';

import StorageError from '../../src/Errors/StorageError.js';
import type { IDeviceRecord } from '../../src/Services/Notifications/DeviceTokenRecords.js';
import DeviceTokenStore from '../../src/Services/Notifications/DeviceTokenStore.js';
import { fakeDeviceRecord } from '../helpers/factories.js';
import FakeFileSystem from '../storage/FakeFileSystem.js';
import seedStaleStaged from '../storage/StaleStaging.js';

/** Path every case reads and writes. */
const DEVICES_PATH = '/data/devices.json';

/** A predecessor moved aside by a quarantining commit. */
const QUARANTINED = /^\/data\/devices\.json\.quarantined-/;

/**
 * Builds a store over a fresh in-memory filesystem, optionally seeding the file.
 * @param contents - File contents to seed, or undefined for no file.
 * @returns The store under test and the filesystem behind it.
 */
function makeStore(contents?: string): { store: DeviceTokenStore; fileSystem: FakeFileSystem } {
  const fileSystem = new FakeFileSystem();
  if (contents !== undefined) fileSystem.seedFile(DEVICES_PATH, contents, 0o644);
  const store = new DeviceTokenStore(fileSystem, DEVICES_PATH);
  return { store, fileSystem };
}

/**
 * Lists the quarantined predecessors on the filesystem.
 * @param fileSystem - Filesystem to inspect.
 * @returns Every quarantined name.
 */
function quarantinedNames(fileSystem: FakeFileSystem): string[] {
  return fileSystem.names().filter((name) => QUARANTINED.test(name));
}

/**
 * Parses the stored file.
 * @param fileSystem - Filesystem holding the file.
 * @returns The parsed contents.
 */
function storedJson(fileSystem: FakeFileSystem): unknown {
  return JSON.parse(fileSystem.contentsOf(DEVICES_PATH));
}

/**
 * The registration a bare token an older release wrote is read as.
 * @param token - The stored token.
 * @returns A registration bound to no sign-in and no credentials.
 */
function legacy(token: string): IDeviceRecord {
  return { token, familyId: null, credentialTag: '', registeredAt: 0 };
}

/**
 * A stored registration with one field replaced by a value the store never writes.
 * @param field - The field to replace.
 * @param value - The value to put there.
 * @returns The stored file's contents.
 */
function storedWith(field: string, value: unknown): string {
  return JSON.stringify({ tokens: [{ ...fakeDeviceRecord(), [field]: value }] });
}

describe('DeviceTokenStore on the secure store', () => {
  it('writes the tokens owner-only', () => {
    const { store, fileSystem } = makeStore();
    store.add(fakeDeviceRecord());
    expect(fileSystem.modeOf(DEVICES_PATH)).toBe(0o600);
  });

  it('writes the registrations as the only record', () => {
    const { store, fileSystem } = makeStore();
    const record = fakeDeviceRecord();
    store.add(record);
    expect(storedJson(fileSystem)).toEqual({ tokens: [record] });
  });

  it('writes a registration made by a browser, with no sign-in', () => {
    const { store, fileSystem } = makeStore();
    const record = fakeDeviceRecord({ familyId: null });
    store.add(record);
    expect(storedJson(fileSystem)).toEqual({ tokens: [record] });
  });

  it('reads a list an older release wrote as registrations bound to nothing', () => {
    const { store } = makeStore(JSON.stringify(['a', 'b']));
    expect(store.list()).toEqual(['a', 'b']);
    expect(store.listRecords()).toEqual([legacy('a'), legacy('b')]);
  });

  it('reads a tokens record an older release wrote as registrations bound to nothing', () => {
    const { store } = makeStore(JSON.stringify({ tokens: ['a'] }));
    expect(store.listRecords()).toEqual([legacy('a')]);
  });

  it('writes an older list back as the tokens record, without moving it aside', () => {
    const { store, fileSystem } = makeStore(JSON.stringify(['a', 'b']));
    const record = fakeDeviceRecord();
    store.add(record);
    expect(storedJson(fileSystem)).toEqual({ tokens: [legacy('a'), legacy('b'), record] });
    expect(quarantinedNames(fileSystem)).toEqual([]);
  });

  it.each([
    ['text that is not JSON', 'not-json'],
    ['a root that is neither a list nor an object', JSON.stringify('a')],
    ['no tokens record', JSON.stringify({})],
    ['a tokens record that is not a list', JSON.stringify({ tokens: 'a' })],
    ['a record besides the tokens', JSON.stringify({ tokens: ['a'], extra: 1 })],
    ['a token that is not a string', JSON.stringify({ tokens: ['a', 1] })],
    ['an older list with a token that is not a string', JSON.stringify(['a', 1])],
    ['a registration carrying a field the store never writes', storedWith('extra', 1)],
    ['a registration without a token', storedWith('token', undefined)],
    ['a registration whose token is not a string', storedWith('token', 1)],
    ['a registration whose family id is not a UUID', storedWith('familyId', 'f')],
    ['a registration whose credential tag is not a lowercase digest', storedWith('credentialTag', 'A'.repeat(64))],
    ['a registration whose time is not a number', storedWith('registeredAt', '1')],
  ])('moves aside a file holding %s on the next write', (_label, contents) => {
    const { store, fileSystem } = makeStore(contents);
    const record = fakeDeviceRecord();
    store.add(record);
    expect(quarantinedNames(fileSystem)).toHaveLength(1);
    expect(storedJson(fileSystem)).toEqual({ tokens: expect.arrayContaining([record]) as unknown });
  });

  it('keeps the string tokens of a file with one that is not a string', () => {
    const { store, fileSystem } = makeStore(JSON.stringify({ tokens: ['a', 1] }));
    const record = fakeDeviceRecord();
    store.add(record);
    expect(storedJson(fileSystem)).toEqual({ tokens: [legacy('a'), record] });
  });

  it('moves aside a file that held a top-level __proto__ key, keeping its tokens', () => {
    const { store, fileSystem } = makeStore('{"__proto__":{"tokens":["x"]},"tokens":["a"]}');
    const record = fakeDeviceRecord();
    store.add(record);
    expect(quarantinedNames(fileSystem)).toHaveLength(1);
    expect(storedJson(fileSystem)).toEqual({ tokens: [legacy('a'), record] });
  });

  it('overwrites an intact file without moving it aside', () => {
    const { store, fileSystem } = makeStore(JSON.stringify({ tokens: ['a'] }));
    store.remove('a');
    expect(storedJson(fileSystem)).toEqual({ tokens: [] });
    expect(quarantinedNames(fileSystem)).toEqual([]);
  });

  it('saves onto no file without looking for one to move aside', () => {
    const { store, fileSystem } = makeStore();
    store.add(fakeDeviceRecord());
    expect(fileSystem.calls.filter((call) => call === 'openForRead')).toHaveLength(1);
  });

  it('replaces the registration of a token registered again', () => {
    const older = fakeDeviceRecord();
    const newer = fakeDeviceRecord({ token: older.token });
    const { store, fileSystem } = makeStore(JSON.stringify({ tokens: [older] }));
    store.add(newer);
    expect(storedJson(fileSystem)).toEqual({ tokens: [newer] });
    expect(quarantinedNames(fileSystem)).toEqual([]);
  });

  it('removes the selected registrations in one write', () => {
    const kept = fakeDeviceRecord();
    const dropped = fakeDeviceRecord();
    const { store, fileSystem } = makeStore(JSON.stringify({ tokens: [kept, dropped] }));
    expect(store.removeWhere((record) => record.token === dropped.token)).toBe(1);
    expect(storedJson(fileSystem)).toEqual({ tokens: [kept] });
    expect(fileSystem.stagedPaths).toHaveLength(1);
  });

  it('writes nothing when no registration is selected for removal', () => {
    const { store, fileSystem } = makeStore(JSON.stringify({ tokens: [fakeDeviceRecord()] }));
    expect(store.removeWhere(() => false)).toBe(0);
    expect(fileSystem.stagedPaths).toEqual([]);
  });

  it('keeps the old file and throws when the new one cannot be staged', () => {
    const { store, fileSystem } = makeStore(JSON.stringify({ tokens: ['a'] }));
    fileSystem.forcedFailures.set('createExclusive', 'ENOSPC');
    expect(() => {
      store.add(fakeDeviceRecord());
    }).toThrow(StorageError);
    expect(storedJson(fileSystem)).toEqual({ tokens: ['a'] });
  });

  it.each([
    ['add', (store: DeviceTokenStore): void => { store.add(fakeDeviceRecord()); }],
    ['remove', (store: DeviceTokenStore): void => { store.remove('a'); }],
    ['removeWhere', (store: DeviceTokenStore): void => { store.removeWhere(() => true); }],
  ] as const)('throws without writing when %s cannot read the file', (_action, write) => {
    const { store, fileSystem } = makeStore(JSON.stringify({ tokens: ['a'] }));
    fileSystem.forcedFailures.set('openForRead', 'EACCES');
    expect(() => {
      write(store);
    }).toThrow(/device tokens/);
    expect(fileSystem.stagedPaths).toEqual([]);
  });

  it('lists no registrations when the file cannot be read', () => {
    const { store, fileSystem } = makeStore(JSON.stringify({ tokens: ['a'] }));
    fileSystem.forcedFailures.set('openForRead', 'EACCES');
    expect(store.list()).toEqual([]);
    expect(store.listRecords()).toEqual([]);
  });

  it('sweeps a staged file an earlier run left behind', () => {
    const { store, fileSystem } = makeStore();
    const staged = seedStaleStaged(fileSystem, DEVICES_PATH);
    const swept = store.sweepStagedLeftovers();
    expect(swept.success && swept.data.removedCount).toBe(1);
    expect(fileSystem.hasEntry(staged)).toBe(false);
  });
});
