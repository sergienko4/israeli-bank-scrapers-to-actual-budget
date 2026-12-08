import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import DeviceTokenStore from '../../src/Services/Notifications/DeviceTokenStore.js';
import createNodeFileSystem from '../../src/Storage/NodeFileSystem.js';
import { fakeDeviceRecord } from '../helpers/factories.js';

let dir: string;
let store: DeviceTokenStore;

/**
 * Path to the device-tokens file in the current temp dir.
 * @returns The absolute file path.
 */
function tokenPath(): string {
  return join(dir, 'devices.json');
}

describe('DeviceTokenStore', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'devices-'));
    store = new DeviceTokenStore(createNodeFileSystem(), tokenPath());
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('lists empty when no file exists', () => {
    expect(store.list()).toEqual([]);
  });

  it('adds and lists a token', () => {
    store.add(fakeDeviceRecord({ token: 'ExponentPushToken[abc]' }));
    expect(store.list()).toEqual(['ExponentPushToken[abc]']);
  });

  it('lists the stored registrations', () => {
    const record = fakeDeviceRecord();
    store.add(record);
    expect(store.listRecords()).toEqual([record]);
  });

  it('writes the device-tokens file owner-only on disk', () => {
    store.add(fakeDeviceRecord());
    expect(statSync(tokenPath()).mode & 0o777).toBe(0o600);
  });

  it('keeps only the latest registration of a token registered twice', () => {
    const older = fakeDeviceRecord({ token: 't' });
    const newer = fakeDeviceRecord({ token: 't' });
    store.add(older);
    store.add(newer);
    expect(store.listRecords()).toEqual([newer]);
  });

  it('removes a token', () => {
    store.add(fakeDeviceRecord({ token: 'a' }));
    store.add(fakeDeviceRecord({ token: 'b' }));
    store.remove('a');
    expect(store.list()).toEqual(['b']);
  });

  it('removes the registrations a predicate selects, and counts them', () => {
    const kept = fakeDeviceRecord();
    const dropped = fakeDeviceRecord();
    store.add(kept);
    store.add(dropped);
    expect(store.removeWhere((record) => record.familyId === dropped.familyId)).toBe(1);
    expect(store.listRecords()).toEqual([kept]);
  });

  it('returns empty on a corrupt file', () => {
    writeFileSync(tokenPath(), 'not-json');
    expect(store.list()).toEqual([]);
  });

  it('returns empty when the file is not a JSON array', () => {
    writeFileSync(tokenPath(), JSON.stringify({ token: 'x' }));
    expect(store.list()).toEqual([]);
  });

  it('ignores non-string entries', () => {
    writeFileSync(tokenPath(), JSON.stringify(['a', 1, 'b']));
    expect(store.list()).toEqual(['a', 'b']);
  });
});
