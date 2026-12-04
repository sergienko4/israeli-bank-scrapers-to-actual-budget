import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import PortalConfigStore from '../../src/Portal/PortalConfigStore.js';
import { buildPortal } from '../../src/Portal/PortalServer.js';
import createNodeFileSystem from '../../src/Storage/NodeFileSystem.js';
import SessionEpochStore from '../../src/Portal/SessionEpochStore.js';
import { seedConfigDir } from '../helpers/portalFactories.js';
import { fakePortalRuntime } from '../helpers/portalFactories.js';

const NOW = 1_700_000_000_000;

let dir: string;
let seedDir: string;
let configPath: string;
let epochPath: string;
let revocationsPath: string;
let previousEpoch: string | undefined;
let previousRevocations: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'portal-session-init-'));
  const seed = seedConfigDir();
  seedDir = seed.dir;
  configPath = seed.path;
  epochPath = join(dir, 'session-epoch.json');
  revocationsPath = join(dir, 'session-revocations.json');
  previousEpoch = process.env.SESSION_EPOCH_PATH;
  previousRevocations = process.env.SESSION_REVOCATIONS_PATH;
  process.env.SESSION_EPOCH_PATH = epochPath;
  process.env.SESSION_REVOCATIONS_PATH = revocationsPath;
});

afterEach(() => {
  if (previousEpoch === undefined) delete process.env.SESSION_EPOCH_PATH;
  else process.env.SESSION_EPOCH_PATH = previousEpoch;
  if (previousRevocations === undefined) delete process.env.SESSION_REVOCATIONS_PATH;
  else process.env.SESSION_REVOCATIONS_PATH = previousRevocations;
  rmSync(dir, { recursive: true, force: true });
  rmSync(seedDir, { recursive: true, force: true });
});

describe('portal session initialization', () => {
  it('fails closed when the epoch exists but the revocation file is missing', async () => {
    writeFileSync(epochPath, JSON.stringify({ epoch: NOW }));
    await expect(
      buildPortal(fakePortalRuntime(), new PortalConfigStore(configPath)),
    ).rejects.toThrow(/revocation/i);
    expect(readFileSync(epochPath, 'utf8')).toBe(JSON.stringify({ epoch: NOW }));
  });

  it('rebuilds a missing epoch above a surviving revocation marker', async () => {
    writeFileSync(revocationsPath, JSON.stringify({ revoked: [], epoch: NOW + 60 }));
    const app = await buildPortal(fakePortalRuntime(), new PortalConfigStore(configPath));
    await app.close();
    const epochStore = new SessionEpochStore(createNodeFileSystem(), epochPath);
    const current = epochStore.current();
    if (!current.success) throw new Error(current.message);
    expect(current.data).toBeGreaterThan(NOW + 60);
    const revoked = JSON.parse(readFileSync(revocationsPath, 'utf8')) as { epoch: number };
    expect(revoked.epoch).toBe(NOW + 60);
  });

  it('can complete a first start after a transient revocation write failure', async () => {
    const missingDir = join(dir, 'not-yet-created');
    process.env.SESSION_REVOCATIONS_PATH = join(missingDir, 'session-revocations.json');
    await expect(
      buildPortal(fakePortalRuntime(), new PortalConfigStore(configPath)),
    ).rejects.toThrow();
    const epochStore = new SessionEpochStore(createNodeFileSystem(), epochPath);
    const missing = epochStore.exists();
    if (missing.success) expect(missing.data).toBe(false);

    mkdirSync(missingDir);
    const app = await buildPortal(fakePortalRuntime(), new PortalConfigStore(configPath));
    await app.close();
  });
});
