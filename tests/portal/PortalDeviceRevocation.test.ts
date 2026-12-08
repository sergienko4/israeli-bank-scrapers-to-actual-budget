/**
 * A phone's push registration lasts exactly as long as the app sign-in that
 * made it. Revoking that sign-in, replaying its spent refresh token, rotating
 * the portal password or tightening the auth mode stops the importer pushing
 * to the phone; a restart or a re-registration does not.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppTokenStore, DEFAULT_REFRESH_TTL_DAYS } from '../../src/Portal/AppTokenStore.js';
import { DEVICE_RECHECK_MS } from '../../src/Portal/DeviceReconciler.js';
import PortalConfigStore from '../../src/Portal/PortalConfigStore.js';
import { buildPortal } from '../../src/Portal/PortalServer.js';
import openSessionEpochStore from '../../src/Portal/SessionEpochWiring.js';
import openDeviceTokenStore from '../../src/Services/Notifications/DeviceTokenStoreWiring.js';
import ExpoPushNotifier from '../../src/Services/Notifications/ExpoPushNotifier.js';
import createNodeFileSystem from '../../src/Storage/NodeFileSystem.js';
import type { IPortalConfig } from '../../src/Types/Index.js';
import { fakeImporterConfig } from '../helpers/factories.js';
import isolateSessionStores from '../helpers/isolateSessionStores.js';
import {
  fakeGoogleConfig, fakePortalConfig, fakePortalRuntime, PORTAL_TEST_PASSWORD, seedConfigDir,
} from '../helpers/portalFactories.js';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../src/Logger/Index.js', () => ({
  getLogger: () => mockLogger,
  createLogger: vi.fn(),
  getLogBuffer: vi.fn(),
  deriveLogFormat: vi.fn(() => 'words'),
}));

const REDIRECT = 'bankimporter://auth';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const PHONE = 'ExponentPushToken[revokedPhone123]';
const LEGACY_PHONE = 'ExponentPushToken[legacyPhone456]';
const ROTATED_PASSWORD = `${PORTAL_TEST_PASSWORD}-rotated`;
const CREDENTIAL_TAG = /^[0-9a-f]{64}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const ENV_KEYS = ['DEVICE_TOKENS_PATH', 'APP_TOKENS_PATH'] as const;
const PORTAL: IPortalConfig = fakePortalConfig({
  app: { enabled: true, redirectUris: [REDIRECT] },
  google: fakeGoogleConfig(),
});

/** Tokens an app sign-in hands back. */
interface IAppSignIn {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly sessionId: string;
}

/** How a registration request proves who sent it. */
interface IRegistrationAuth {
  readonly bearer?: string;
  readonly cookie?: string;
}

let app: FastifyInstance;
let configDir: string;
let configPath: string;
let storeDir: string;
let restoreSessionStores: () => void;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

/**
 * Builds the portal over the seeded files, as a boot or restart does.
 * @returns The built portal.
 */
async function startPortal(): Promise<FastifyInstance> {
  const runtime = fakePortalRuntime({ portal: PORTAL });
  return await buildPortal(runtime, new PortalConfigStore(configPath));
}

/**
 * Restarts the portal over the same files.
 * @returns Resolves once the new portal is built.
 */
async function restartPortal(): Promise<void> {
  await app.close();
  app = await startPortal();
}

/**
 * Logs in with a password.
 * @param password - The portal password to present.
 * @returns The portal_session cookie value.
 */
async function loginCookie(password: string = PORTAL_TEST_PASSWORD): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { password } });
  return res.cookies.find((c) => c.name === 'portal_session')?.value ?? '';
}

/**
 * Runs the real app sign-in: authorize + approve with the cookie, then the
 * PKCE code exchange.
 * @param cookie - Operator's portal_session cookie.
 * @returns The issued access/refresh tokens and session id.
 */
async function signInApp(cookie: string): Promise<IAppSignIn> {
  const query = new URLSearchParams({
    redirect_uri: REDIRECT, code_challenge: CHALLENGE, code_challenge_method: 'S256', state: 's1', device_name: 'Phone',
  }).toString();
  const asked = await app.inject({ method: 'GET', url: `/auth/app/authorize?${query}`, cookies: { portal_session: cookie } });
  const approvedQuery = String(asked.headers.location).split('?')[1] ?? '';
  const approved = await app.inject({ method: 'GET', url: `/auth/app/authorize?${approvedQuery}`, cookies: { portal_session: cookie } });
  const code = new URL(String(approved.headers.location)).searchParams.get('code') ?? '';
  const res = await app.inject({
    method: 'POST', url: '/auth/app/token', payload: { code, code_verifier: VERIFIER, redirect_uri: REDIRECT },
  });
  expect(res.statusCode).toBe(200);
  return res.json<IAppSignIn>();
}

/**
 * Registers the phone's push token.
 * @param auth - The bearer and/or cookie the request presents.
 * @returns HTTP status of POST /api/devices.
 */
async function registerPush(auth: IRegistrationAuth): Promise<number> {
  const headers = auth.bearer === undefined ? {} : { authorization: `Bearer ${auth.bearer}` };
  const cookies: Record<string, string> =
    auth.cookie === undefined ? {} : { portal_session: auth.cookie };
  const res = await app.inject({
    method: 'POST', url: '/api/devices', headers, cookies, payload: { token: PHONE },
  });
  return res.statusCode;
}

/**
 * Sends one importer notification through the production notifier with fetch
 * (the Expo boundary) mocked, and returns every recipient token.
 * @returns The `to` fields of all messages posted to Expo.
 */
async function pushRecipients(): Promise<string[]> {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
  vi.stubGlobal('fetch', fetchMock);
  const notifier = new ExpoPushNotifier(openDeviceTokenStore());
  await notifier.sendOtpRequest('hapoalim', 'req-1');
  const calls = fetchMock.mock.calls as [string, { body: string }][];
  return calls.flatMap(([, init]) => (JSON.parse(init.body) as { to: string }[]).map((m) => m.to));
}

/**
 * Status of a guarded API call made with the app's bearer token.
 * @param accessToken - App bearer token.
 * @returns HTTP status of GET /api/config.
 */
async function bearerStatus(accessToken: string): Promise<number> {
  const res = await app.inject({ method: 'GET', url: '/api/config', headers: { authorization: `Bearer ${accessToken}` } });
  return res.statusCode;
}

/**
 * Status of a guarded API call made with a browser cookie.
 * @param cookie - Operator's portal_session cookie.
 * @returns HTTP status of GET /api/config.
 */
async function cookieStatus(cookie: string): Promise<number> {
  const res = await app.inject({ method: 'GET', url: '/api/config', cookies: { portal_session: cookie } });
  return res.statusCode;
}

/**
 * Saves the portal block through the config API, as the settings page does.
 * @param cookie - Operator's portal_session cookie.
 * @param edit - Changes to make to the masked portal block.
 * @returns HTTP status of PUT /api/config.
 */
async function savePortal(
  cookie: string, edit: (portal: Record<string, unknown>) => void,
): Promise<number> {
  const masked = await app.inject({ method: 'GET', url: '/api/config', cookies: { portal_session: cookie } });
  const config = masked.json<{ portal: Record<string, unknown> }>();
  edit(config.portal);
  const put = await app.inject({ method: 'PUT', url: '/api/config', cookies: { portal_session: cookie }, payload: config });
  return put.statusCode;
}

/**
 * Presents a refresh token to the refresh endpoint.
 * @param refreshToken - The refresh token to present.
 * @returns The HTTP status and, on success, the replacement refresh token.
 */
async function refresh(refreshToken: string): Promise<{ status: number; refreshToken: string }> {
  const res = await app.inject({ method: 'POST', url: '/auth/app/refresh', payload: { refreshToken } });
  const body = res.json<{ refreshToken?: string }>();
  return { status: res.statusCode, refreshToken: body.refreshToken ?? '' };
}

/**
 * Signs an app out the way the app itself does.
 * @param signIn - The sign-in to end.
 * @returns HTTP status of POST /auth/app/revoke.
 */
async function signOutApp(signIn: IAppSignIn): Promise<number> {
  const res = await app.inject({ method: 'POST', url: '/auth/app/revoke', payload: { refreshToken: signIn.refreshToken } });
  return res.statusCode;
}

/**
 * Opens the app-token store directly, with no device clean-up attached.
 * @returns The store at the test's app-tokens path.
 */
function rawAppTokens(): AppTokenStore {
  return new AppTokenStore(createNodeFileSystem(), join(storeDir, 'app-tokens.json'));
}

/**
 * Reads the refresh-token family an app sign-in belongs to.
 * @param signIn - The sign-in to look up.
 * @returns The family id, or undefined when the sign-in is not live.
 */
function familyOf(signIn: IAppSignIn): string | undefined {
  return rawAppTokens().list().find((record) => record.id === signIn.sessionId)?.familyId;
}

/**
 * Points the device store beneath a regular file, so every open of it fails
 * with ENOTDIR. A directory would not do: the store reads one as damaged and
 * empty, which is a successful read.
 * @returns Restores the working device-store path.
 */
function breakDeviceStore(): () => void {
  const working = process.env.DEVICE_TOKENS_PATH;
  const blocker = join(storeDir, 'not-a-directory');
  writeFileSync(blocker, '');
  process.env.DEVICE_TOKENS_PATH = join(blocker, 'devices.json');
  return () => {
    process.env.DEVICE_TOKENS_PATH = working;
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  storeDir = mkdtempSync(join(tmpdir(), 'push-devices-'));
  restoreSessionStores = isolateSessionStores(storeDir);
  process.env.DEVICE_TOKENS_PATH = join(storeDir, 'devices.json');
  process.env.APP_TOKENS_PATH = join(storeDir, 'app-tokens.json');
  const seed = seedConfigDir(fakeImporterConfig({ portal: PORTAL }));
  configDir = seed.dir;
  configPath = seed.path;
  app = await startPortal();
});

afterEach(async () => {
  vi.useRealTimers();
  await app.close();
  vi.unstubAllGlobals();
  restoreSessionStores();
  rmSync(configDir, { recursive: true, force: true });
  rmSync(storeDir, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('push devices follow the app sign-in that registered them', () => {
  it('pushes to a device registered by a live app sign-in', async () => {
    const signIn = await signInApp(await loginCookie());
    expect(await registerPush({ bearer: signIn.accessToken })).toBe(200);
    expect(await pushRecipients()).toContain(PHONE);
  });

  it('stops pushing to a device whose sign-in the operator revoked', async () => {
    const cookie = await loginCookie();
    const signIn = await signInApp(cookie);
    await registerPush({ bearer: signIn.accessToken });
    const revoke = await app.inject({ method: 'DELETE', url: `/api/app/sessions/${signIn.sessionId}`, cookies: { portal_session: cookie } });
    expect(revoke.statusCode).toBe(200);
    expect(await bearerStatus(signIn.accessToken)).toBe(401);
    expect(await pushRecipients()).not.toContain(PHONE);
  });

  it('stops pushing to a device whose app signed itself out', async () => {
    const signIn = await signInApp(await loginCookie());
    await registerPush({ bearer: signIn.accessToken });
    expect(await signOutApp(signIn)).toBe(200);
    expect(await bearerStatus(signIn.accessToken)).toBe(401);
    expect(await pushRecipients()).not.toContain(PHONE);
  });

  it('stops pushing to a device whose spent refresh token was replayed', async () => {
    const signIn = await signInApp(await loginCookie());
    await registerPush({ bearer: signIn.accessToken });
    const first = await refresh(signIn.refreshToken);
    expect((await refresh(first.refreshToken)).status).toBe(200);
    const replay = await refresh(signIn.refreshToken);
    expect(replay.status).toBe(400);
    expect(await bearerStatus(signIn.accessToken)).toBe(401);
    expect(await pushRecipients()).not.toContain(PHONE);
  });

  it('stops pushing to every device once the portal password changes', async () => {
    const cookie = await loginCookie();
    const signIn = await signInApp(cookie);
    await registerPush({ bearer: signIn.accessToken });
    const saved = await savePortal(cookie, (portal) => { portal.passwordHash = ROTATED_PASSWORD; });
    expect(saved).toBe(200);
    expect(await bearerStatus(signIn.accessToken)).toBe(401);
    expect(await pushRecipients()).not.toContain(PHONE);
  });

  it('stops pushing to every device once the auth mode is tightened', async () => {
    const cookie = await loginCookie();
    const signIn = await signInApp(cookie);
    await registerPush({ bearer: signIn.accessToken });
    const saved = await savePortal(cookie, (portal) => { portal.authMode = 'both'; });
    expect(saved).toBe(200);
    expect(await bearerStatus(signIn.accessToken)).toBe(401);
    expect(await pushRecipients()).not.toContain(PHONE);
  });

  it('keeps pushing to a live device across a portal restart', async () => {
    const signIn = await signInApp(await loginCookie());
    await registerPush({ bearer: signIn.accessToken });
    await restartPortal();
    expect(await pushRecipients()).toContain(PHONE);
  });

  it('drops, at boot, a device an older release registered, without moving the file aside', async () => {
    writeFileSync(join(storeDir, 'devices.json'), JSON.stringify({ tokens: [LEGACY_PHONE] }));
    await restartPortal();
    expect(await pushRecipients()).not.toContain(LEGACY_PHONE);
    expect(readdirSync(storeDir).filter((name) => name.includes('.quarantined-'))).toEqual([]);
  });

  it('drops, at boot, a device whose sign-in ended while the portal was down', async () => {
    const signIn = await signInApp(await loginCookie());
    await registerPush({ bearer: signIn.accessToken });
    await app.close();
    rawAppTokens().revokeFamily(familyOf(signIn) ?? '');
    app = await startPortal();
    expect(await pushRecipients()).not.toContain(PHONE);
  });
});

describe('registering a push device', () => {
  it('binds a device registered with an app bearer to that sign-in', async () => {
    const signIn = await signInApp(await loginCookie());
    expect(await registerPush({ bearer: signIn.accessToken })).toBe(200);
    const familyId = familyOf(signIn);
    expect(familyId).toBeDefined();
    expect(openDeviceTokenStore().listRecords()).toEqual([{
      token: PHONE, familyId, credentialTag: expect.stringMatching(CREDENTIAL_TAG) as unknown,
      registeredAt: expect.any(Number) as unknown,
    }]);
  });

  it('binds a device registered with only a browser cookie to no sign-in', async () => {
    expect(await registerPush({ cookie: await loginCookie() })).toBe(200);
    expect(openDeviceTokenStore().listRecords()).toEqual([{
      token: PHONE, familyId: null, credentialTag: expect.stringMatching(CREDENTIAL_TAG) as unknown,
      registeredAt: expect.any(Number) as unknown,
    }]);
  });

  it('refuses a registration whose bearer is invalid, even with a valid cookie', async () => {
    const cookie = await loginCookie();
    expect(await registerPush({ cookie, bearer: 'not-a-portal-token' })).toBe(401);
    expect(openDeviceTokenStore().list()).toEqual([]);
  });

  it('refuses a registration whose bearer predates the session epoch, even with a valid cookie', async () => {
    const signIn = await signInApp(await loginCookie());
    expect(openSessionEpochStore().bump(Date.now() + 1000).success).toBe(true);
    expect(await bearerStatus(signIn.accessToken)).toBe(401);
    const cookie = await loginCookie();
    expect(await cookieStatus(cookie)).toBe(200);
    expect(await registerPush({ cookie, bearer: signIn.accessToken })).toBe(401);
    expect(openDeviceTokenStore().list()).toEqual([]);
  });

  it('moves a device registered again to the newer sign-in', async () => {
    const cookie = await loginCookie();
    const first = await signInApp(cookie);
    await registerPush({ bearer: first.accessToken });
    const second = await signInApp(cookie);
    await registerPush({ bearer: second.accessToken });
    await signOutApp(first);
    expect(await pushRecipients()).toContain(PHONE);
    await signOutApp(second);
    expect(await pushRecipients()).not.toContain(PHONE);
  });
});

describe('device clean-up that cannot complete', () => {
  it('still revokes the sign-in, and logs the failure, when its device cannot be removed', async () => {
    const cookie = await loginCookie();
    const signIn = await signInApp(cookie);
    await registerPush({ bearer: signIn.accessToken });
    const restore = breakDeviceStore();
    const revoke = await app.inject({ method: 'DELETE', url: `/api/app/sessions/${signIn.sessionId}`, cookies: { portal_session: cookie } });
    restore();
    expect(revoke.statusCode).toBe(200);
    expect(await bearerStatus(signIn.accessToken)).toBe(401);
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.any(String), expect.objectContaining({ event: 'device-purge-failed' }),
    );
  });

  it('keeps, and warns about, a device whose sign-in cannot be checked', async () => {
    const signIn = await signInApp(await loginCookie());
    await registerPush({ bearer: signIn.accessToken });
    await app.close();
    writeFileSync(join(storeDir, 'app-tokens.json'), 'not-json');
    app = await startPortal();
    expect(await pushRecipients()).toContain(PHONE);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.any(String), expect.objectContaining({ event: 'device-reconcile-skipped' }),
    );
  });

  it('retries, on the next authorized request, a clean-up the config save could not finish', async () => {
    const cookie = await loginCookie();
    expect(await registerPush({ cookie })).toBe(200);
    const restore = breakDeviceStore();
    const saved = await savePortal(cookie, (portal) => { portal.passwordHash = ROTATED_PASSWORD; });
    restore();
    expect(saved).toBe(200);
    expect(await pushRecipients()).toContain(PHONE);
    expect(await cookieStatus(await loginCookie(ROTATED_PASSWORD))).toBe(200);
    expect(await pushRecipients()).not.toContain(PHONE);
  });
});

describe('devices re-checked while the portal keeps running', () => {
  it('drops a device whose sign-in expired, at the first authorized request once a re-check is due', async () => {
    const signIn = await signInApp(await loginCookie());
    await registerPush({ bearer: signIn.accessToken });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ((DEFAULT_REFRESH_TTL_DAYS + 1) * DAY_MS) });
    expect(familyOf(signIn)).toBeUndefined();
    expect(await cookieStatus(await loginCookie())).toBe(200);
    expect(await pushRecipients()).not.toContain(PHONE);
  });

  it('drops a device whose removal failed at revoke, once a re-check is due and not before', async () => {
    const cookie = await loginCookie();
    const signIn = await signInApp(cookie);
    await registerPush({ bearer: signIn.accessToken });
    const restore = breakDeviceStore();
    await app.inject({ method: 'DELETE', url: `/api/app/sessions/${signIn.sessionId}`, cookies: { portal_session: cookie } });
    restore();
    expect(await cookieStatus(cookie)).toBe(200);
    expect(await pushRecipients()).toContain(PHONE);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + DEVICE_RECHECK_MS });
    expect(await cookieStatus(cookie)).toBe(200);
    expect(await pushRecipients()).not.toContain(PHONE);
  });

  it('drops a device kept while its sign-in could not be checked, at the next re-check', async () => {
    const cookie = await loginCookie();
    const signIn = await signInApp(cookie);
    await registerPush({ bearer: signIn.accessToken });
    const tokensPath = join(storeDir, 'app-tokens.json');
    rawAppTokens().revokeFamily(familyOf(signIn) ?? '');
    const revoked = readFileSync(tokensPath);
    writeFileSync(tokensPath, 'not-json');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + DEVICE_RECHECK_MS });
    expect(await cookieStatus(cookie)).toBe(200);
    expect(await pushRecipients()).toContain(PHONE);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.any(String), expect.objectContaining({ event: 'device-reconcile-skipped' }),
    );
    writeFileSync(tokensPath, revoked);
    vi.setSystemTime(Date.now() + DEVICE_RECHECK_MS);
    expect(await cookieStatus(cookie)).toBe(200);
    expect(await pushRecipients()).not.toContain(PHONE);
  });

  it('retries a re-check that could not open the device store at the next re-check, not on every request', async () => {
    const cookie = await loginCookie();
    const signIn = await signInApp(cookie);
    await registerPush({ bearer: signIn.accessToken });
    rawAppTokens().revokeFamily(familyOf(signIn) ?? '');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + DEVICE_RECHECK_MS });
    const restore = breakDeviceStore();
    expect(await cookieStatus(cookie)).toBe(200);
    expect(await cookieStatus(cookie)).toBe(200);
    restore();
    const failedPasses = mockLogger.error.mock.calls
      .filter(([, context]) => context?.event === 'device-reconcile-failed');
    expect(failedPasses).toHaveLength(1);
    expect(await pushRecipients()).toContain(PHONE);
    vi.setSystemTime(Date.now() + DEVICE_RECHECK_MS);
    expect(await cookieStatus(cookie)).toBe(200);
    expect(await pushRecipients()).not.toContain(PHONE);
  });
});
