/**
 * E2E: the Docker helpers' diagnostics. A container that crashes on boot must
 * be reported at once, with what it wrote to stderr, where a crash trace lands;
 * a running one must not be reported as exited.
 */

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { waitForActualServer } from './helpers/actualServerRunner.js';
import { containerLogs, hasDockerImage, hasExited, LEAST_PRIVILEGE_ARGS } from './helpers/dockerRunner.js';

const DOCKER_IMAGE = 'israeli-bank-importer:e2e';
const CRASH_SCRIPT = "console.log('boot output'); console.error('crash trace'); process.exit(3)";
// Nothing listens on the discard port, so a wait there can only end through the crash check.
const CLOSED_URL = 'http://127.0.0.1:9';

describe.runIf(hasDockerImage())('Docker helper diagnostics', () => {
  const container = `e2e-crash-${randomUUID().slice(0, 8)}`;

  beforeAll(() => {
    const args = ['run', '--name', container, ...LEAST_PRIVILEGE_ARGS, '--entrypoint', 'node', DOCKER_IMAGE];
    const run = spawnSync('docker', [...args, '-e', CRASH_SCRIPT], { encoding: 'utf8', timeout: 30_000 });
    // The script exits 3; any other status means Docker never ran it, so no case below would be valid.
    expect(run.status, run.stderr).toBe(3);
  });

  afterAll(() => {
    spawnSync('docker', ['rm', '-f', container], { timeout: 30_000 });
  });

  it('reports the container as exited', () => {
    expect(hasExited(container)).toBe(true);
  });

  it('reports a container Docker has no record of as exited', () => {
    expect(hasExited(`${container}-missing`)).toBe(true);
  });

  it('reports a running container as not exited', () => {
    const running = `${container}-running`;
    const args = ['run', '-d', '--name', running, ...LEAST_PRIVILEGE_ARGS, '--entrypoint', 'node', DOCKER_IMAGE];
    const run = spawnSync('docker', [...args, '-e', 'setTimeout(() => {}, 60_000)'], {
      encoding: 'utf8', timeout: 30_000,
    });
    try {
      expect(run.status, run.stderr).toBe(0);
      expect(hasExited(running)).toBe(false);
    } finally {
      spawnSync('docker', ['rm', '-f', running], { timeout: 30_000 });
    }
  });

  it('keeps what the container wrote to stdout and stderr', () => {
    const logs = containerLogs(container, 30);

    expect(logs).toContain('boot output');
    expect(logs).toContain('crash trace');
  });

  it('stops waiting for the Actual server once its container has exited', async () => {
    const started = Date.now();

    await expect(waitForActualServer({ container, network: 'unused', hostUrl: CLOSED_URL }))
      .rejects.toThrow(/exited before answering[\s\S]*crash trace/);
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
