/**
 * Docker helpers for running a real Actual server in E2E tests. The server
 * joins a private network the importer container can join too, publishes its
 * port to the host for the test process, and is seeded with a budget through
 * the routes the Actual app itself uses.
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';

import { errorMessage } from '../../../src/Utils/Index.js';
import { containerLogs, hasExited, LEAST_PRIVILEGE_ARGS } from './dockerRunner.js';

/**
 * The Actual server release matching the locked @actual-app/api (26.12.0),
 * pinned to its multi-arch index digest. Dependabot does not read this file:
 * bump it by hand when the API package moves.
 */
const ACTUAL_SERVER_IMAGE = 'actualbudget/actual-server:26.12.0'
  + '@sha256:8d54b6672b0f006b24280899baa16feb84f68b4e79b14040aaaed4227ebe3316';
/**
 * The image's non-root user, which owns `/data`. Without capabilities, the
 * image's default root user cannot create the server's folders there.
 */
const ACTUAL_SERVER_USER = '1001:1001';
const SERVER_PORT = '5006';
/** Covers a first pull of the image. */
const START_TIMEOUT_MS = 180_000;
const READY_TIMEOUT_MS = 60_000;
const POLL_INTERVAL_MS = 500;
const REQUEST_TIMEOUT_MS = 10_000;
const LOG_TAIL_LINES = 30;

/**
 * Hook timeout for starting, waiting for and seeding the server: the first
 * pull, the readiness wait, and a minute for the short Docker calls and the
 * seed requests, so a slow step normally fails with its own error first.
 */
export const ACTUAL_SERVER_SETUP_MS = START_TIMEOUT_MS + READY_TIMEOUT_MS + 60_000;

/** Host name containers on the server's network use to reach it. */
export const ACTUAL_SERVER_HOST = 'actual-server';

/** A started Actual server. */
export interface IActualServer {
  /** Container name, chosen before the container starts so teardown always finds it. */
  container: string;
  /** Private network; its containers reach the server at {@link ACTUAL_SERVER_HOST}. */
  network: string;
  /** Host URL of the server's published port, for the test process. */
  hostUrl: string;
}

/**
 * Runs a Docker CLI command.
 * @param args - Docker CLI arguments.
 * @param timeout - Milliseconds before the command is killed.
 * @returns The command's trimmed output.
 */
function docker(args: string[], timeout = 30_000): string {
  const env = { ...process.env, MSYS_NO_PATHCONV: '1' };
  return execFileSync('docker', args, { encoding: 'utf8', env, stdio: 'pipe', timeout }).trim();
}

/**
 * Runs a Docker CLI command for teardown, ignoring failures.
 * @param args - Docker CLI arguments.
 */
function dockerQuietly(args: string[]): void {
  try {
    docker(args);
  } catch (error: unknown) {
    void errorMessage(error);
  }
}

/**
 * Builds the arguments that start the server with the least privilege it runs with.
 * @param server - The server to start; names its container and network.
 * @returns Argument array for {@link docker}.
 */
function serverRunArgs(server: IActualServer): string[] {
  return [
    'run', '-d', '--name', server.container, ...LEAST_PRIVILEGE_ARGS, '--user', ACTUAL_SERVER_USER,
    '--network', server.network, '--network-alias', ACTUAL_SERVER_HOST,
    '-p', `127.0.0.1::${SERVER_PORT}`, ACTUAL_SERVER_IMAGE,
  ];
}

/**
 * Reads the host port Docker assigned to the server's port.
 * @param container - Docker container name.
 * @returns The host URL of that port.
 */
function publishedUrl(container: string): string {
  const mapping = docker(['port', container, `${SERVER_PORT}/tcp`]).split('\n')[0] ?? '';
  const port = Number(mapping.split(':').pop());
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`No host port mapped for the Actual server: ${mapping}`);
  }
  return `http://127.0.0.1:${String(port)}`;
}

/**
 * Asks the server once whether it needs its first-run setup, which its API
 * answers only once it is up.
 * @param hostUrl - Host URL of the server.
 * @returns True when the API answered with HTTP 200.
 */
async function serverAnswers(hostUrl: string): Promise<boolean> {
  try {
    const resp = await fetch(`${hostUrl}/account/needs-bootstrap`, {
      signal: AbortSignal.timeout(2_000),
    });
    return resp.ok;
  } catch (error: unknown) {
    void errorMessage(error);
    return false;
  }
}

/**
 * Builds the error for a server that did not start or answer, with its recent log.
 * @param server - The started server.
 * @param reason - What went wrong.
 * @returns The error to throw.
 */
function notReady(server: IActualServer, reason: string): Error {
  return new Error(`Actual server ${reason}.\n${containerLogs(server.container, LOG_TAIL_LINES)}`);
}

/**
 * Waits until the server's API answers, failing fast if its container stops.
 * @param server - The started server.
 * @returns Resolves when the API answers; rejects with the server's log otherwise.
 */
export async function waitForActualServer(server: IActualServer): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await serverAnswers(server.hostUrl)) return;
    if (hasExited(server.container)) throw notReady(server, 'exited before answering');
    // The server boots in its own container; this bounded poll is the retry backoff.
    await setTimeout(POLL_INTERVAL_MS);
  }
  throw notReady(server, `did not answer at ${server.hostUrl}`);
}

/**
 * Removes the server's container and network. Best-effort teardown.
 * @param server - The server to remove.
 */
export function stopActualServer(server: IActualServer): void {
  dockerQuietly(['rm', '-f', server.container]);
  dockerQuietly(['network', 'rm', server.network]);
}

/**
 * Starts the Actual server on a new private network. It is still booting on
 * return: await {@link waitForActualServer} before using it, and call
 * {@link stopActualServer} even when that wait fails.
 * @returns The started server.
 */
export function startActualServer(): IActualServer {
  const network = `actual-e2e-${randomUUID().slice(0, 8)}`;
  const server: IActualServer = { container: `${network}-server`, network, hostUrl: '' };
  try {
    docker(['network', 'create', network]);
    docker(serverRunArgs(server), START_TIMEOUT_MS);
    server.hostUrl = publishedUrl(server.container);
    return server;
  } catch (error: unknown) {
    // Removing the container discards its log, so the error reads it first.
    const failure = notReady(server, `did not start: ${errorMessage(error).trim()}`);
    stopActualServer(server);
    throw failure;
  }
}

/**
 * Sends one seed request and reads its JSON reply.
 * @param url - Host URL of the route.
 * @param init - The request.
 * @returns The parsed reply.
 */
async function seedRequest<T>(url: string, init: RequestInit): Promise<T> {
  const resp = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!resp.ok) throw new Error(`${new URL(url).pathname} failed (HTTP ${String(resp.status)})`);
  return await resp.json() as T;
}

/**
 * Sets the server's password, as its first-run setup screen does.
 * @param hostUrl - Host URL of the server.
 * @param password - The server password to set.
 * @returns A session token.
 */
async function bootstrapServer(hostUrl: string, password: string): Promise<string> {
  const reply = await seedRequest<{ data?: { token?: string } }>(`${hostUrl}/account/bootstrap`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  const token = reply.data?.token;
  if (!token) throw new Error('Bootstrap returned no session token');
  return token;
}

/**
 * Uploads a budget file, as the Actual app does when a budget first syncs.
 * The server stores the bytes as they are; only the sync ID it assigns matters here.
 * @param hostUrl - Host URL of the server.
 * @param token - Session token.
 * @returns The sync ID the server assigned to the budget.
 */
async function uploadBudget(hostUrl: string, token: string): Promise<string> {
  const reply = await seedRequest<{ groupId?: string }>(`${hostUrl}/sync/upload-user-file`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/encrypted-file', 'X-ACTUAL-TOKEN': token,
      'X-ACTUAL-NAME': 'E2E budget', 'X-ACTUAL-FILE-ID': randomUUID(),
    },
    body: 'e2e budget file',
  });
  if (!reply.groupId) throw new Error('Upload returned no sync ID');
  return reply.groupId;
}

/**
 * Sets the server's password and stores one budget on the server.
 * @param server - The running server.
 * @param password - The server password to set.
 * @returns The budget's sync ID.
 */
export async function seedBudget(server: IActualServer, password: string): Promise<string> {
  const token = await bootstrapServer(server.hostUrl, password);
  return await uploadBudget(server.hostUrl, token);
}
