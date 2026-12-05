import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import PortalConfigStore from '../../src/Portal/PortalConfigStore.js';
import { buildPortal } from '../../src/Portal/PortalServer.js';
import createNodeFileSystem from '../../src/Storage/NodeFileSystem.js';
import SessionEpochStore from '../../src/Portal/SessionEpochStore.js';
import SessionRevocationStore from '../../src/Portal/SessionRevocationStore.js';
import SessionState from '../../src/Portal/SessionState.js';
import { isFail } from '../../src/Types/Index.js';
import { fakePortalRuntime, seedConfigDir } from '../helpers/portalFactories.js';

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
  vi.useRealTimers();
  if (previousEpoch === undefined) delete process.env.SESSION_EPOCH_PATH;
  else process.env.SESSION_EPOCH_PATH = previousEpoch;
  if (previousRevocations === undefined) delete process.env.SESSION_REVOCATIONS_PATH;
  else process.env.SESSION_REVOCATIONS_PATH = previousRevocations;
  rmSync(dir, { recursive: true, force: true });
  rmSync(seedDir, { recursive: true, force: true });
});

describe('portal session initialization', () => {
  it('fails closed when the epoch exists but the revocation file is missing', async () => {
    const epoch = JSON.stringify({ epoch: NOW, revokedThrough: 0 });
    writeFileSync(epochPath, epoch);
    await expect(
      buildPortal(fakePortalRuntime(), new PortalConfigStore(configPath)),
    ).rejects.toThrow(/revocation/i);
    expect(readFileSync(epochPath, 'utf8')).toBe(epoch);
  });

  it('fails closed when the epoch is missing after deployment', async () => {
    const revocations = JSON.stringify({ revoked: [], epoch: NOW + 60 });
    writeFileSync(revocationsPath, revocations);
    await expect(
      buildPortal(fakePortalRuntime(), new PortalConfigStore(configPath)),
    ).rejects.toThrow(/epoch/i);
    expect(readFileSync(revocationsPath, 'utf8')).toBe(revocations);
  });

  it('cuts past the durable bound when the marker is ahead at boot', async () => {
    writeFileSync(
      epochPath,
      JSON.stringify({ epoch: NOW, revokedThrough: NOW + 60, issuedThrough: 0 }),
    );
    writeFileSync(revocationsPath, JSON.stringify({
      revoked: [{ jti: 'jti-a', expiresAt: NOW + 60_000, iat: NOW + 30 }],
      epoch: NOW + 20,
    }));
    const app = await buildPortal(fakePortalRuntime(), new PortalConfigStore(configPath));
    await app.close();
    const epoch = JSON.parse(readFileSync(epochPath, 'utf8')) as {
      epoch: number; revokedThrough: number; issuedThrough: number;
    };
    expect(epoch).toEqual({
      epoch: NOW + 61, revokedThrough: NOW + 60, issuedThrough: 0,
    });
  });

  it('keeps an expired tombstone bound at boot and rejects it after loss', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    writeFileSync(
      epochPath,
      JSON.stringify({ epoch: NOW, revokedThrough: 0, issuedThrough: 0 }),
    );
    writeFileSync(revocationsPath, JSON.stringify({
      revoked: [{ jti: 'jti-old', expiresAt: NOW - 1, iat: NOW + 30 }],
      epoch: NOW,
    }));
    const app = await buildPortal(fakePortalRuntime(), new PortalConfigStore(configPath));
    await app.close();
    const epoch = JSON.parse(readFileSync(epochPath, 'utf8')) as {
      epoch: number; revokedThrough: number; issuedThrough: number;
    };
    expect(epoch).toEqual({
      epoch: NOW, revokedThrough: NOW + 30, issuedThrough: 0,
    });

    writeFileSync(revocationsPath, JSON.stringify({ revoked: [], epoch: NOW }));
    const reopenedEpoch = new SessionEpochStore(createNodeFileSystem(), epochPath);
    const reopenedRevocations = new SessionRevocationStore(createNodeFileSystem(), revocationsPath);
    const state = new SessionState(reopenedRevocations, reopenedEpoch);
    const bumped = state.bumpPast(0);
    if (isFail(bumped)) throw new Error(bumped.message);
    expect(bumped.data).toBeGreaterThan(NOW + 30);
  });

  it('cuts past a newer marker without lowering the revoked bound', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW - 1_000);
    writeFileSync(epochPath, JSON.stringify({ epoch: NOW, revokedThrough: NOW + 10 }));
    writeFileSync(revocationsPath, JSON.stringify({ revoked: [], epoch: NOW + 20 }));
    const app = await buildPortal(fakePortalRuntime(), new PortalConfigStore(configPath));
    await app.close();
    const epoch = JSON.parse(readFileSync(epochPath, 'utf8')) as {
      epoch: number; revokedThrough: number;
    };
    expect(epoch).toEqual({
      epoch: NOW + 21, revokedThrough: NOW + 10, issuedThrough: 0,
    });
    const revocations = JSON.parse(readFileSync(revocationsPath, 'utf8')) as {
      epoch: number;
    };
    expect(revocations.epoch).toBe(NOW + 20);
  });

  it('raises the revoked bound from the list without lowering the epoch', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW - 1_000);
    writeFileSync(epochPath, JSON.stringify({ epoch: NOW, revokedThrough: NOW + 10 }));
    writeFileSync(revocationsPath, JSON.stringify({
      revoked: [{ jti: 'jti-a', expiresAt: NOW + 60_000, iat: NOW + 30 }],
      epoch: NOW,
    }));
    const app = await buildPortal(fakePortalRuntime(), new PortalConfigStore(configPath));
    await app.close();
    const epoch = JSON.parse(readFileSync(epochPath, 'utf8')) as {
      epoch: number; revokedThrough: number;
    };
    expect(epoch).toEqual({
      epoch: NOW, revokedThrough: NOW + 30, issuedThrough: 0,
    });
  });

  it('preserves expired tombstones when clearing bootstrap', async () => {
    writeFileSync(epochPath, JSON.stringify({ epoch: NOW, revokedThrough: NOW }));
    const entry = { jti: 'jti-old', expiresAt: NOW - 1, iat: 0 };
    writeFileSync(revocationsPath, JSON.stringify({
      revoked: [entry], epoch: NOW, bootstrap: true,
    }));
    const app = await buildPortal(fakePortalRuntime(), new PortalConfigStore(configPath));
    await app.close();
    const revocations = JSON.parse(readFileSync(revocationsPath, 'utf8')) as {
      revoked: unknown[]; bootstrap?: boolean;
    };
    expect(revocations.bootstrap).toBeUndefined();
    expect(revocations.revoked).toEqual([entry]);
  });

  it('clears a leftover bootstrap marker without losing the bounds', async () => {
    writeFileSync(epochPath, JSON.stringify({ epoch: NOW, revokedThrough: NOW + 20 }));
    writeFileSync(revocationsPath, JSON.stringify({
      revoked: [{ jti: 'jti-a', expiresAt: NOW + 60_000, iat: NOW + 10 }],
      epoch: NOW,
      bootstrap: true,
    }));
    const app = await buildPortal(fakePortalRuntime(), new PortalConfigStore(configPath));
    await app.close();
    const revocations = JSON.parse(readFileSync(revocationsPath, 'utf8')) as {
      epoch: number; bootstrap?: boolean;
    };
    expect(revocations.bootstrap).toBeUndefined();
    expect(revocations.epoch).toBe(NOW);
    const epoch = JSON.parse(readFileSync(epochPath, 'utf8')) as {
      epoch: number; revokedThrough: number;
    };
    expect(epoch).toEqual({ epoch: NOW, revokedThrough: NOW + 20 });
  });

  it('resumes a first start after a transient epoch write failure', async () => {
    const missingDir = join(dir, 'missing-epoch');
    process.env.SESSION_EPOCH_PATH = join(missingDir, 'session-epoch.json');
    await expect(
      buildPortal(fakePortalRuntime(), new PortalConfigStore(configPath)),
    ).rejects.toThrow();
    const started = JSON.parse(readFileSync(revocationsPath, 'utf8')) as {
      bootstrap?: boolean;
    };
    expect(started.bootstrap).toBe(true);

    mkdirSync(missingDir);
    const app = await buildPortal(fakePortalRuntime(), new PortalConfigStore(configPath));
    await app.close();
    const completed = JSON.parse(readFileSync(revocationsPath, 'utf8')) as {
      bootstrap?: boolean;
    };
    expect(completed.bootstrap).toBeUndefined();
    const again = await buildPortal(fakePortalRuntime(), new PortalConfigStore(configPath));
    await again.close();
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
