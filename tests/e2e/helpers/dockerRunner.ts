/**
 * Shared helper to run the importer Docker container and capture output.
 * Used by E2E tests that need to verify Docker exit codes and log output.
 */

import { execFileSync, execFile, spawnSync } from 'child_process';
import { existsSync, readdirSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';

const FIXTURES_DIR = join(import.meta.dirname, '..', 'fixtures');
const DOCKER_IMAGE = 'israeli-bank-importer:e2e';

/**
 * The hardening the shipped compose files apply: no Linux capabilities and no
 * setuid escalation. Importer and portal E2E containers run with it, so the
 * documented least-privilege deployment stays proven.
 */
export const LEAST_PRIVILEGE_ARGS: readonly string[] = [
  '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
];

export interface DockerRunResult {
  exitCode: number;
  /** Everything the container printed: its stdout, then its stderr. Docker's log keeps both. */
  output: string;
}

export interface DockerRunOptions {
  configPath: string;
  budgetId?: string;
  mockScraperDir?: string;
  mockScraperFile?: string;
  env?: Record<string, string>;
  volumes?: string[];
  networkHost?: boolean;
  /** Docker network to join, so the container reaches other containers on it by name. */
  network?: string;
  /** Script the container runs: `dist/Index.js` (the importer, default) or `dist/Portal.js`. */
  entry?: string;
  /** Extra args appended after the entry script (e.g. ['--validate']) */
  nodeArgs?: string[];
}

export function runImporterDocker(options: DockerRunOptions): DockerRunResult {
  const nodeArgs = options.nodeArgs ?? [];
  const entry = options.entry ?? 'dist/Index.js';
  const args = ['run', '--rm', ...LEAST_PRIVILEGE_ARGS, ...buildArgs(options), DOCKER_IMAGE, 'node', entry, ...nodeArgs];
  const run = spawnSync('docker', args, { encoding: 'utf8', timeout: 60_000 });
  return { exitCode: run.status ?? 1, output: (run.stdout ?? '') + (run.stderr ?? '') };
}

/** Async version — doesn't block event loop (needed for webhook tests). */
export function runImporterDockerAsync(options: DockerRunOptions): Promise<DockerRunResult> {
  const args = ['run', '--rm', ...LEAST_PRIVILEGE_ARGS, ...buildArgs(options), DOCKER_IMAGE, 'node', 'dist/Index.js'];
  return new Promise((resolve) => {
    execFile('docker', args, { encoding: 'utf8', timeout: 60_000 }, (error, stdout, stderr) => {
      if (error) {
        const code = (error as { code?: number }).code;
        resolve({ exitCode: code ?? 1, output: (stdout ?? '') + (stderr ?? '') });
      } else {
        resolve({ exitCode: 0, output: stdout + stderr });
      }
    });
  });
}

function buildArgs(options: DockerRunOptions): string[] {
  const args: string[] = [];

  if (options.networkHost) args.push('--network', 'host');
  if (options.network !== undefined) args.push('--network', options.network);

  args.push('-v', `${options.configPath}:/app/config.json:ro`);
  if (options.mockScraperDir) args.push('-v', `${options.mockScraperDir}:/app/mock-scraper-dir:ro`);
  if (options.mockScraperFile) args.push('-v', `${options.mockScraperFile}:/app/mock-scraper.json:ro`);
  if (options.budgetId) args.push('-v', `${join(FIXTURES_DIR, 'e2e-data')}:/app/data`);
  for (const vol of options.volumes ?? []) args.push('-v', vol);

  if (options.mockScraperDir) args.push('-e', 'E2E_MOCK_SCRAPER_DIR=/app/mock-scraper-dir');
  if (options.mockScraperFile) args.push('-e', 'E2E_MOCK_SCRAPER_FILE=/app/mock-scraper.json');
  if (options.budgetId) args.push('-e', `E2E_LOCAL_BUDGET_ID=${options.budgetId}`);
  for (const [key, value] of Object.entries(options.env ?? {})) args.push('-e', `${key}=${value}`);

  return args;
}

export function getFixturesDir(): string {
  return FIXTURES_DIR;
}

/**
 * Reports whether the E2E image is present, so Docker suites can skip without it.
 * A Docker CLI that does not answer in time fails the run instead: returning
 * false would skip every Docker suite and hide the stall.
 * @returns True when the image exists; false when it, the CLI, or the daemon is missing.
 */
export function hasDockerImage(): boolean {
  try {
    execFileSync('docker', ['image', 'inspect', DOCKER_IMAGE], { stdio: 'pipe', timeout: 30_000 });
    return true;
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'ETIMEDOUT') throw error;
    return false;
  }
}

/**
 * Reports whether a container has stopped, e.g. crashed on boot, or is gone,
 * e.g. removed by a teardown that ran first. Either way, waiting on it is over.
 * @param container - Docker container id or name.
 * @returns True when Docker reports the container as exited or dead, or has no such container.
 */
export function hasExited(container: string): boolean {
  const args = ['container', 'inspect', '-f', '{{.State.Status}}', container];
  const run = spawnSync('docker', args, { encoding: 'utf8', timeout: 30_000 });
  if (/no such container/i.test(run.stderr ?? '')) return true;
  const status = (run.stdout ?? '').trim();
  return status === 'exited' || status === 'dead';
}

/**
 * Reads a container's recent log. Docker replays what the container wrote to
 * stderr on its own stderr, where a crash trace lands, so both streams are kept.
 * @param container - Docker container id or name.
 * @param tail - Number of log lines to read.
 * @returns The container's stdout lines, then its stderr lines.
 */
export function containerLogs(container: string, tail: number): string {
  const args = ['logs', '--tail', String(tail), container];
  const run = spawnSync('docker', args, { encoding: 'utf8', timeout: 30_000 });
  return (run.stdout ?? '') + (run.stderr ?? '');
}

/**
 * Reads a file the importer wrote to the e2e data volume, as the image's own
 * user. The runtime files are owner-only, and on CI the runner's user is not
 * the image's, so the host cannot read them directly.
 * @param name - File name under /app/data.
 * @returns The file's contents.
 */
export function readDataFileAsImageUser(name: string): string {
  const dataDir = join(FIXTURES_DIR, 'e2e-data');
  const args = [
    'run', '--rm', ...LEAST_PRIVILEGE_ARGS, '-v', `${dataDir}:/app/data:ro`,
    DOCKER_IMAGE, 'cat', `/app/data/${name}`,
  ];
  return execFileSync('docker', args, { encoding: 'utf8', stdio: 'pipe', timeout: 30_000 });
}

export function findBudgetId(): string | null {
  const dataDir = join(FIXTURES_DIR, 'e2e-data');
  if (!existsSync(dataDir)) return null;
  return readdirSync(dataDir).find(e => e.startsWith('e2e-test-budget-')) ?? null;
}

export function writeTempConfig(name: string, config: object): string {
  const path = join(FIXTURES_DIR, `config-${name}.json`);
  writeFileSync(path, JSON.stringify(config, null, 2));
  return path;
}

export function createTempFileTracker() {
  const paths: string[] = [];
  return {
    track(path: string): void { paths.push(path); },
    cleanup(): void {
      for (const p of paths) { if (existsSync(p)) unlinkSync(p); }
      paths.length = 0;
    },
  };
}
