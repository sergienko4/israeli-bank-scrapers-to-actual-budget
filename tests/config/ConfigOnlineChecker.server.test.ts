import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import {
  createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConfigValidator, runValidateMode } from '../../src/Config/ConfigValidator.js';
import { runConfigValidation } from '../../src/Scheduler/Telegram/ConfigHelpers.js';
import type { IImporterConfig } from '../../src/Types/Index.js';
import { fakeUuid } from '../helpers/factories.js';
import { TEST_CREDENTIAL, TEST_CREDENTIAL_SHORT } from '../helpers/testCredentials.js';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../src/Logger/Index.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/Logger/Index.js')>(),
  getLogger: () => mockLogger,
}));

interface IFakeRequest {
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

interface IFakeReply {
  readonly status: number;
  readonly body: unknown;
}

type RouteHandler = (request: IFakeRequest) => IFakeReply;

const SESSION_TOKEN = 'fake-session-token';
const SEEDED_SYNC_ID = fakeUuid();

/**
 * Reads the password from a JSON login body.
 * @param request - The received request.
 * @returns The password, or undefined when the body is not a JSON login.
 */
function loginPassword(request: IFakeRequest): unknown {
  if (request.headers['content-type']?.startsWith('application/json') !== true) return undefined;
  try {
    return (JSON.parse(request.body) as { password?: unknown }).password;
  } catch {
    return undefined;
  }
}

/**
 * `POST /account/login`: a JSON body with the server password gets a session token.
 * @param request - The received request.
 * @returns The token reply, or the refusal for any other body.
 */
function login(request: IFakeRequest): IFakeReply {
  if (loginPassword(request) !== TEST_CREDENTIAL) {
    return { status: 400, body: { status: 'error', reason: 'invalid-password' } };
  }
  return { status: 200, body: { status: 'ok', data: { token: SESSION_TOKEN } } };
}

/**
 * `GET /sync/list-user-files`: the session token gets the budget files the server holds.
 * @param request - The received request.
 * @returns The file list, or 401 without a valid token.
 */
function listUserFiles(request: IFakeRequest): IFakeReply {
  if (request.headers['x-actual-token'] !== SESSION_TOKEN) {
    return { status: 401, body: { status: 'error', reason: 'unauthorized' } };
  }
  const file = {
    deleted: 0, fileId: fakeUuid(), groupId: SEEDED_SYNC_ID, name: 'Budget', encryptKeyId: null,
  };
  return { status: 200, body: { status: 'ok', data: [file] } };
}

// The routes actual-server 26.12.0 serves for these checks (checked against
// the image), keyed `METHOD path`. This fake answers anything else with 404.
const SERVER_ROUTES: ReadonlyMap<string, RouteHandler> = new Map([
  ['GET /', (): IFakeReply => ({ status: 200, body: 'Actual' })],
  ['POST /account/login', login],
  ['GET /sync/list-user-files', listUserFiles],
]);

interface IReceivedRequest {
  readonly method: string;
  readonly path: string;
}

// Where a reverse proxy mounts the server: '' when it is served at the root.
let mountPath = '';
const received: IReceivedRequest[] = [];
let server: Server;
let serverURL: string;

/**
 * Finds the route a request reaches through the mount path. Paths match
 * exactly, as @actual-app/api sends them.
 * @param request - The method and path as sent.
 * @returns The route handler, or undefined when the server serves no such route.
 */
function routeFor(request: IReceivedRequest): RouteHandler | undefined {
  if (!request.path.startsWith(mountPath)) return undefined;
  const path = request.path.slice(mountPath.length) || '/';
  return SERVER_ROUTES.get(`${request.method} ${path}`);
}

/**
 * Answers one request from the route table and records what it asked for.
 * @param req - The incoming request.
 * @param body - The full request body.
 * @param res - The response to write.
 */
function answer(req: IncomingMessage, body: string, res: ServerResponse): void {
  const [path = '/'] = (req.url ?? '/').split('?');
  const request = { method: req.method ?? '', path };
  received.push(request);
  const handler = routeFor(request);
  // typeof, not truthiness: CodeQL (js/unvalidated-dynamic-method-call) treats
  // a handler looked up by request data as maybe not a function until a typeof
  // check proves it is one.
  const reply = typeof handler === 'function'
    ? handler({ headers: req.headers, body })
    : { status: 404, body: 'Not Found' };
  res.writeHead(reply.status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(reply.body));
}

/**
 * Collects the request body, then answers it.
 * @param req - The incoming request.
 * @param res - The response to write.
 */
function handle(req: IncomingMessage, res: ServerResponse): void {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => { chunks.push(chunk); });
  req.on('end', () => { answer(req, Buffer.concat(chunks).toString('utf8'), res); });
}

/**
 * Lists the received requests the server serves no route for.
 * @returns `METHOD path` of each unserved request, as sent.
 */
function unservedRequests(): string[] {
  return received
    .filter(request => !routeFor(request))
    .map(request => `${request.method} ${request.path}`);
}

/**
 * Builds a config that passes the offline checks and points at the fake server.
 * @param syncId - The budget sync ID to look up.
 * @param url - The server URL; the fake server's root by default.
 * @returns The importer config.
 */
function makeConfig(syncId: string, url = serverURL): IImporterConfig {
  return {
    actual: {
      init: { dataDir: './data', password: TEST_CREDENTIAL, serverURL: url },
      budget: { syncId, password: null },
    },
    banks: {
      discount: {
        id: '123', password: TEST_CREDENTIAL_SHORT, num: 'ABC', daysBack: 7,
        targets: [{ actualAccountId: fakeUuid(), reconcile: true, accounts: 'all' }],
      },
    },
  } as IImporterConfig;
}

beforeAll(async () => {
  server = createServer(handle);
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  serverURL = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => { server.close(() => { resolve(); }); });
});

beforeEach(() => {
  received.length = 0;
  mountPath = '';
  mockLogger.info.mockClear();
});

// Each server URL form the importer accepts, and where the server sits behind it.
const SERVER_URL_FORMS = [
  { form: 'the root', mount: '', suffix: '' },
  { form: 'the root with a trailing slash', mount: '', suffix: '/' },
  { form: 'a sub-path', mount: '/actual', suffix: '/actual' },
  { form: 'a sub-path with a trailing slash', mount: '/actual', suffix: '/actual/' },
];

// @actual-app/api appends each endpoint to the server URL as text, after any
// query or fragment, so its login reaches `/account` and fails. The check must
// fail the same way instead of passing a config the import cannot use.
const UNUSABLE_URL_FORMS = [
  { form: 'a query', suffix: '/?x=1' },
  { form: 'a fragment', suffix: '/#top' },
];

describe('online budget check against the Actual server routes', () => {
  it.each(SERVER_URL_FORMS)('sends every request to a served route at $form', async form => {
    mountPath = form.mount;
    const config = makeConfig(SEEDED_SYNC_ID, `${serverURL}${form.suffix}`);
    const results = await ConfigValidator.validateOnline(config);
    expect(unservedRequests()).toEqual([]);
    expect(results.map(r => r.status)).toEqual(['pass', 'pass']);
  });

  it.each(UNUSABLE_URL_FORMS)('fails at login, as the import does, for a URL with $form', async form => {
    const config = makeConfig(SEEDED_SYNC_ID, `${serverURL}${form.suffix}`);
    const results = await ConfigValidator.validateOnline(config);
    expect(received).toEqual([{ method: 'GET', path: '/' }, { method: 'POST', path: '/account' }]);
    expect(results.find(r => r.check === 'actual.budget')).toEqual({
      check: 'actual.budget', status: 'fail', message: 'Cannot verify budget: login failed (HTTP 404)',
    });
  });

  it('finds a budget the server holds', async () => {
    const results = await ConfigValidator.validateOnline(makeConfig(SEEDED_SYNC_ID));
    expect(results.find(r => r.check === 'actual.budget')).toEqual({
      check: 'actual.budget', status: 'pass',
      message: `Budget ${SEEDED_SYNC_ID.slice(0, 8)}… found on server`,
    });
  });

  it('reports a budget the server does not hold as not found', async () => {
    const unknownSyncId = fakeUuid();
    const results = await ConfigValidator.validateOnline(makeConfig(unknownSyncId));
    expect(results.find(r => r.check === 'actual.budget')).toEqual({
      check: 'actual.budget', status: 'fail',
      message: `Budget "${unknownSyncId}" not found — check syncId in Settings → Advanced`,
    });
  });
});

/**
 * Returns the report `--validate` logged.
 * @returns The logged validation report, or '' when none was logged.
 */
function loggedReport(): string {
  const lines = mockLogger.info.mock.calls.map(call => String(call[0]));
  return lines.find(line => line.startsWith('Config Validation Report')) ?? '';
}

const OUTPUTS = [
  {
    name: '--validate',
    run: async (): Promise<string> => { await runValidateMode(); return loggedReport(); },
  },
  { name: '/check_config', run: runConfigValidation },
];

describe('--validate and /check_config against the Actual server routes', () => {
  const originalConfigPath = process.env.CONFIG_PATH;
  let configDir: string;

  /**
   * Writes the config file both outputs load.
   * @param syncId - The budget sync ID to look up.
   */
  function writeConfig(syncId: string): void {
    writeFileSync(join(configDir, 'config.json'), JSON.stringify(makeConfig(syncId)));
  }

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), 'online-check-'));
    process.env.CONFIG_PATH = join(configDir, 'config.json');
  });

  afterEach(() => {
    if (originalConfigPath === undefined) delete process.env.CONFIG_PATH;
    else process.env.CONFIG_PATH = originalConfigPath;
    rmSync(configDir, { recursive: true, force: true });
  });

  it.each(OUTPUTS)('$name reports the budget found', async ({ run }) => {
    writeConfig(SEEDED_SYNC_ID);
    const report = await run();
    expect(report).toContain(`[PASS] Budget ${SEEDED_SYNC_ID.slice(0, 8)}… found on server`);
    expect(report).not.toContain('[FAIL]');
    expect(unservedRequests()).toEqual([]);
  });

  it.each(OUTPUTS)('$name reports an unknown budget as not found', async ({ run }) => {
    const unknownSyncId = fakeUuid();
    writeConfig(unknownSyncId);
    const report = await run();
    expect(report).toContain(`[FAIL] Budget "${unknownSyncId}" not found`);
    expect(unservedRequests()).toEqual([]);
  });

  it('--validate exits 0 when the server holds the budget', async () => {
    writeConfig(SEEDED_SYNC_ID);
    expect(await runValidateMode()).toBe(0);
  });
});
