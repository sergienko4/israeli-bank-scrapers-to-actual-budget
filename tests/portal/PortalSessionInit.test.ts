import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { FastifyReply, FastifyRequest } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import PortalConfigStore from '../../src/Portal/PortalConfigStore.js';
import { createSession } from '../../src/Portal/PortalSession.js';
import { logout } from '../../src/Portal/PortalSessionLifecycle.js';
import { buildPortal } from '../../src/Portal/PortalServer.js';
import createNodeFileSystem from '../../src/Storage/NodeFileSystem.js';
import SessionEpochStore from '../../src/Portal/SessionEpochStore.js';
import SessionRevocationStore from '../../src/Portal/SessionRevocationStore.js';
import SessionState from '../../src/Portal/SessionState.js';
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
    writeFileSync(epochPath, JSON.stringify({ epoch: NOW }));
    await expect(
      buildPortal(fakePortalRuntime(), new PortalConfigStore(configPath)),
    ).rejects.toThrow(/revocation/i);
    expect(readFileSync(epochPath, 'utf8')).toBe(JSON.stringify({ epoch: NOW }));
  });

  it('fails closed when the epoch is missing after deployment', async () => {
    const revocations = JSON.stringify({ revoked: [], epoch: NOW + 60 });
    writeFileSync(revocationsPath, revocations);
    await expect(
      buildPortal(fakePortalRuntime(), new PortalConfigStore(configPath)),
    ).rejects.toThrow(/epoch/i);
    expect(readFileSync(revocationsPath, 'utf8')).toBe(revocations);
  });

  it('fails closed after a logout fallback bump loses the epoch', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW + 60);
    const runtime = fakePortalRuntime();
    const epochStore = new SessionEpochStore(createNodeFileSystem(), epochPath);
    const revocations = new SessionRevocationStore(createNodeFileSystem(), revocationsPath);
    epochStore.initialize(NOW);
    revocations.initialize(NOW);
    const state = new SessionState(revocations, epochStore);
    const token = createSession(
      { google: false, password: true, fingerprint: 'fp', typ: 'cookie' },
      runtime.sessionSecret, { ttlMs: 60_000, issuedAt: NOW + 60 },
    );
    writeFileSync(revocationsPath, 'not-json{');
    const clearCookie = vi.fn();
    const code = vi.fn();
    const send = vi.fn();
    const reply = { clearCookie, code, send } as unknown as FastifyReply;
    clearCookie.mockReturnValue(reply);
    code.mockReturnValue(reply);
    send.mockReturnValue(reply);
    await logout(
      { cookies: { portal_session: token } } as unknown as FastifyRequest,
      reply, { rt: runtime, state },
    );
    const bumped = epochStore.current();
    if (!bumped.success) throw new Error(bumped.message);
    expect(bumped.data).toBeGreaterThan(NOW + 60);
    writeFileSync(
      revocationsPath, JSON.stringify({ revoked: [], epoch: bumped.data }),
    );
    rmSync(epochPath);
    vi.setSystemTime(NOW + 10);
    await expect(
      buildPortal(runtime, new PortalConfigStore(configPath)),
    ).rejects.toThrow(/epoch/i);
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
