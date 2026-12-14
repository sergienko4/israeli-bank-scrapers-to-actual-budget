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
import { LEAST_PRIVILEGE_ARGS } from './dockerRunner.js';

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

/** Host name containers on the server's network use to reach it. */
export const ACTUAL_SERVER_HOST = 'actual-server';

/** A running Actual server. */
export interface IActualServer {
  /** Docker container id; empty until the container starts. */
  id: string;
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
 * @param network - The private network to join.
 * @returns Argument array for {@link docker}.
 */
function serverRunArgs(network: string): string[] {
  return [
    'run', '-d', ...LEAST_PRIVILEGE_ARGS, '--user', ACTUAL_SERVER_USER,
    '--network', network, '--network-alias', ACTUAL_SERVER_HOST,
    '-p', `127.0.0.1::${SERVER_PORT}`, ACTUAL_SERVER_IMAGE,
  ];
}

/**
 * Reads the host port Docker assigned to the server's port.
 * @param id - Docker container id.
 * @returns The host URL of that port.
 */
function publishedUrl(id: string): string {
  const mapping = docker(['port', id, `${SERVER_PORT}/tcp`]).split('\n')[0] ?? '';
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
 * Waits until the server's API answers.
 * @param server - The started server.
 * @returns Resolves when the API answers; rejects with the server's log otherwise.
 */
async function waitForServer(server: IActualServer): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await serverAnswers(server.hostUrl)) return;
    // The server boots in its own container; this bounded poll is the retry backoff.
    await setTimeout(POLL_INTERVAL_MS);
  }
  const log = docker(['logs', '--tail', '30', server.id]);
  throw new Error(`Actual server did not answer at ${server.hostUrl}.\n${log}`);
}

/**
 * Removes the server's container and network. Best-effort teardown.
 * @param server - The server to remove.
 */
export function stopActualServer(server: IActualServer): void {
  if (server.id !== '') dockerQuietly(['rm', '-f', server.id]);
  dockerQuietly(['network', 'rm', server.network]);
}

/**
 * Starts the Actual server on a new private network and waits until it answers.
 * @returns The running server.
 */
export async function startActualServer(): Promise<IActualServer> {
  const network = `actual-e2e-${randomUUID().slice(0, 8)}`;
  docker(['network', 'create', network]);
  const server: IActualServer = { id: '', network, hostUrl: '' };
  try {
    server.id = docker(serverRunArgs(network), START_TIMEOUT_MS);
    server.hostUrl = publishedUrl(server.id);
    await waitForServer(server);
    return server;
  } catch (error: unknown) {
    stopActualServer(server);
    throw error;
  }
}

/**
 * Sets the server's password, as its first-run setup screen does.
 * @param hostUrl - Host URL of the server.
 * @param password - The server password to set.
 * @returns A session token.
 */
async function bootstrapServer(hostUrl: string, password: string): Promise<string> {
  const resp = await fetch(`${hostUrl}/account/bootstrap`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  const body = await resp.json() as { data?: { token?: string } };
  const token = body.data?.token;
  if (!resp.ok || token === undefined) throw new Error(`Bootstrap failed (HTTP ${String(resp.status)})`);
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
  const resp = await fetch(`${hostUrl}/sync/upload-user-file`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/encrypted-file', 'X-ACTUAL-TOKEN': token,
      'X-ACTUAL-NAME': 'E2E budget', 'X-ACTUAL-FILE-ID': randomUUID(),
    },
    body: 'e2e budget file',
  });
  const body = await resp.json() as { groupId?: string };
  if (!resp.ok || body.groupId === undefined) throw new Error(`Upload failed (HTTP ${String(resp.status)})`);
  return body.groupId;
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
