import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import PortalConfigStore from '../../src/Portal/PortalConfigStore.js';
import { DEVICES_MAX } from '../../src/Portal/PortalRateLimit.js';
import { buildPortal } from '../../src/Portal/PortalServer.js';
import { fakePortalRuntime, PORTAL_TEST_PASSWORD, seedConfigDir } from '../helpers/portalFactories.js';

let app: FastifyInstance;
let dir: string;
let devicesPath: string;
const originalDevicesPath = process.env.DEVICE_TOKENS_PATH;
const TOKEN = 'ExponentPushToken[abc123]';
const OTHER_TOKEN = 'ExponentPushToken[def456]';
const UNKNOWN_ID = '000000000000';

/**
 * Logs in with the seeded portal password and returns the session cookie value.
 * @returns The portal_session cookie string.
 */
async function loginCookie(): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { password: PORTAL_TEST_PASSWORD } });
  return res.cookies[0].value;
}

/**
 * The id the device list shows for a token, computed independently of the portal.
 * @param token - The Expo push token.
 * @returns The first 12 hex digits of the token's SHA-256.
 */
function idOf(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 12);
}

/**
 * Registers a push token through the API.
 * @param cookie - The portal_session cookie value.
 * @param token - The Expo push token to register.
 */
async function register(cookie: string, token: string): Promise<void> {
  const res = await app.inject({
    method: 'POST', url: '/api/devices', cookies: { portal_session: cookie }, payload: { token },
  });
  expect(res.statusCode).toBe(200);
}

describe('Portal /api/devices', () => {
  beforeEach(async () => {
    const seed = seedConfigDir();
    dir = mkdtempSync(join(tmpdir(), 'portal-dev-'));
    devicesPath = join(dir, 'devices.json');
    process.env.DEVICE_TOKENS_PATH = devicesPath;
    app = await buildPortal(fakePortalRuntime(), new PortalConfigStore(seed.path));
    rmSync(seed.dir, { recursive: true, force: true });
  });

  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
    if (originalDevicesPath === undefined) {
      delete process.env.DEVICE_TOKENS_PATH;
    } else {
      process.env.DEVICE_TOKENS_PATH = originalDevicesPath;
    }
  });

  it('guards /api/devices behind auth', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/devices', payload: { token: TOKEN } });
    expect(res.statusCode).toBe(401);
  });

  it('registers a valid Expo token', async () => {
    const cookie = await loginCookie();
    const res = await app.inject({
      method: 'POST', url: '/api/devices', cookies: { portal_session: cookie }, payload: { token: TOKEN },
    });
    expect(res.statusCode).toBe(200);
    expect(readFileSync(devicesPath, 'utf8')).toContain(TOKEN);
  });

  it('saves the token owner-only at DEVICE_TOKENS_PATH', async () => {
    const cookie = await loginCookie();
    await app.inject({
      method: 'POST', url: '/api/devices', cookies: { portal_session: cookie }, payload: { token: TOKEN },
    });
    expect(JSON.parse(readFileSync(devicesPath, 'utf8'))).toEqual({
      tokens: [{
        token: TOKEN, familyId: null, credentialTag: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
        registeredAt: expect.any(Number) as unknown,
      }],
    });
    expect(statSync(devicesPath).mode & 0o777).toBe(0o600);
  });

  it('rejects an invalid token with 400', async () => {
    const cookie = await loginCookie();
    const res = await app.inject({
      method: 'POST', url: '/api/devices', cookies: { portal_session: cookie }, payload: { token: 'nope' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('unregisters a token', async () => {
    const cookie = await loginCookie();
    await app.inject({
      method: 'POST', url: '/api/devices', cookies: { portal_session: cookie }, payload: { token: TOKEN },
    });
    const del = await app.inject({
      method: 'DELETE', url: '/api/devices', cookies: { portal_session: cookie }, payload: { token: TOKEN },
    });
    expect(del.statusCode).toBe(200);
    expect(readFileSync(devicesPath, 'utf8')).not.toContain(TOKEN);
  });

  describe('listing and removing devices by id', () => {
    it.each([
      ['GET', '/api/devices'],
      ['DELETE', `/api/devices/${UNKNOWN_ID}`],
    ] as const)('guards %s %s behind auth', async (method, url) => {
      const res = await app.inject({ method, url });
      expect(res.statusCode).toBe(401);
    });

    it('lists each registered device by a short id, never by its token', async () => {
      const cookie = await loginCookie();
      await register(cookie, TOKEN);
      await register(cookie, OTHER_TOKEN);
      const res = await app.inject({ method: 'GET', url: '/api/devices', cookies: { portal_session: cookie } });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([
        { id: idOf(TOKEN), familyId: null, registeredAt: expect.any(Number) as unknown },
        { id: idOf(OTHER_TOKEN), familyId: null, registeredAt: expect.any(Number) as unknown },
      ]);
      expect(res.body).not.toContain('PushToken');
    });

    it('lists no devices before any registers', async () => {
      const cookie = await loginCookie();
      const res = await app.inject({ method: 'GET', url: '/api/devices', cookies: { portal_session: cookie } });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([]);
    });

    it('removes the device a listed id names, and only that one', async () => {
      const cookie = await loginCookie();
      await register(cookie, TOKEN);
      await register(cookie, OTHER_TOKEN);
      const res = await app.inject({
        method: 'DELETE', url: `/api/devices/${idOf(TOKEN)}`, cookies: { portal_session: cookie },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true });
      const saved = readFileSync(devicesPath, 'utf8');
      expect(saved).not.toContain(TOKEN);
      expect(saved).toContain(OTHER_TOKEN);
    });

    it('answers 404 for a well-formed id no device has', async () => {
      const cookie = await loginCookie();
      await register(cookie, TOKEN);
      const res = await app.inject({
        method: 'DELETE', url: `/api/devices/${UNKNOWN_ID}`, cookies: { portal_session: cookie },
      });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: 'Unknown device' });
      expect(readFileSync(devicesPath, 'utf8')).toContain(TOKEN);
    });

    it('refuses a malformed id with 400', async () => {
      const cookie = await loginCookie();
      const res = await app.inject({
        method: 'DELETE', url: '/api/devices/not-an-id', cookies: { portal_session: cookie },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'Invalid device id' });
    });

    it.each([
      ['GET', '/api/devices'],
      ['DELETE', `/api/devices/${UNKNOWN_ID}`],
    ] as const)('answers %s %s with the generic 500 when the device store cannot be read', async (method, url) => {
      const cookie = await loginCookie();
      const blocker = join(dir, 'not-a-directory');
      writeFileSync(blocker, '');
      process.env.DEVICE_TOKENS_PATH = join(blocker, 'devices.json');
      const res = await app.inject({ method, url, cookies: { portal_session: cookie } });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: 'Internal server error' });
    });

    const DAMAGE: Record<string, () => void> = {
      'not JSON': () => { writeFileSync(devicesPath, '{', { mode: 0o600 }); },
      'a symlink': () => {
        const target = join(dir, 'elsewhere.json');
        writeFileSync(target, JSON.stringify({ tokens: [TOKEN] }), { mode: 0o600 });
        symlinkSync(target, devicesPath);
      },
      'not a list of tokens': () => {
        writeFileSync(devicesPath, JSON.stringify({ tokens: { 0: TOKEN } }), { mode: 0o600 });
      },
    };

    it.each([
      ['GET', '/api/devices', 'not JSON'],
      ['DELETE', `/api/devices/${idOf(TOKEN)}`, 'not JSON'],
      ['GET', '/api/devices', 'a symlink'],
      ['DELETE', `/api/devices/${idOf(TOKEN)}`, 'a symlink'],
      ['GET', '/api/devices', 'not a list of tokens'],
      ['DELETE', `/api/devices/${idOf(TOKEN)}`, 'not a list of tokens'],
    ] as const)('answers %s %s with the generic 500 when the device file is %s', async (method, url, damage) => {
      const cookie = await loginCookie();
      DAMAGE[damage]();
      const res = await app.inject({ method, url, cookies: { portal_session: cookie } });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: 'Internal server error' });
    });

    it('still lists the usable devices of a file holding an entry it cannot use', async () => {
      const cookie = await loginCookie();
      writeFileSync(devicesPath, JSON.stringify({ tokens: [TOKEN, 1] }), { mode: 0o600 });
      const res = await app.inject({ method: 'GET', url: '/api/devices', cookies: { portal_session: cookie } });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([{ id: idOf(TOKEN), familyId: null, registeredAt: expect.any(Number) as unknown }]);
    });

    it.each([
      ['GET', '/api/devices'],
      ['DELETE', `/api/devices/${UNKNOWN_ID}`],
    ] as const)('caps %s %s at the device-list rate limit', async (method, url) => {
      const cookie = await loginCookie();
      const res = await app.inject({ method, url, cookies: { portal_session: cookie } });
      expect(Number(res.headers['x-ratelimit-limit'])).toBe(DEVICES_MAX);
    });
  });
});
