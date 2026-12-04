import { rmSync } from 'node:fs';

import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import PortalConfigStore from '../../src/Portal/PortalConfigStore.js';
import { readSession } from '../../src/Portal/PortalSession.js';
import { buildPortal } from '../../src/Portal/PortalServer.js';
import SessionRevocationStore from '../../src/Portal/SessionRevocationStore.js';
import createNodeFileSystem from '../../src/Storage/NodeFileSystem.js';
import { isFail, isSuccess } from '../../src/Types/Index.js';
import { fakeImporterConfig } from '../helpers/factories.js';
import {
  fakePortalConfig, fakePortalRuntime, PORTAL_TEST_PASSWORD, seedConfigDir,
} from '../helpers/portalFactories.js';

const REDIRECT = 'bankimporter://auth';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

let app: FastifyInstance;
let dir: string;
let runtime: ReturnType<typeof fakePortalRuntime>;

/**
 * Logs in with the seeded password and returns the session cookie.
 * @returns The portal_session cookie value.
 */
async function loginCookie(): Promise<string> {
  const res = await app.inject({
    method: 'POST', url: '/auth/login', payload: { password: PORTAL_TEST_PASSWORD },
  });
  expect(res.statusCode).toBe(200);
  return res.cookies[0].value;
}

/**
 * Revokes one session by its signed jti.
 * @param cookie - Signed portal cookie.
 */
function revokeCookie(cookie: string): void {
  const session = readSession(cookie, runtime.sessionSecret);
  if (!isSuccess(session)) throw new Error(session.message);
  const { jti, iat, expires } = session.data;
  if (jti === undefined || iat === undefined) throw new Error('missing session identity');
  const store = new SessionRevocationStore(
    createNodeFileSystem(), process.env.SESSION_REVOCATIONS_PATH ?? '',
  );
  const revoked = store.revoke(jti, expires, { iat, now: Date.now() });
  if (isFail(revoked)) throw new Error(revoked.message);
}

/**
 * Builds the app-authorize URL for the enabled test app.
 * @returns The URL with valid PKCE parameters.
 */
function authorizeUrl(): string {
  const params = new URLSearchParams({
    redirect_uri: REDIRECT,
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    state: 'state-123',
  });
  return `/auth/app/authorize?${params.toString()}`;
}

describe('portal auth state wiring', () => {
  beforeEach(async () => {
    const portal = fakePortalConfig({
      app: { enabled: true, redirectUris: [REDIRECT] },
    });
    const seed = seedConfigDir(fakeImporterConfig({ portal }));
    dir = seed.dir;
    runtime = fakePortalRuntime({ portal });
    app = await buildPortal(runtime, new PortalConfigStore(seed.path));
  });

  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports a revoked cookie as unauthorized on /auth/status', async () => {
    const cookie = await loginCookie();
    revokeCookie(cookie);
    const res = await app.inject({
      method: 'GET', url: '/auth/status', cookies: { portal_session: cookie },
    });
    expect(res.json()).toMatchObject({
      google: false, password: false, authorized: false,
    });
  });

  it('rejects a revoked bearer token on /api', async () => {
    const issued = await app.inject({
      method: 'POST', url: '/auth/token', payload: { password: PORTAL_TEST_PASSWORD },
    });
    expect(issued.statusCode).toBe(200);
    const token = (issued.json() as { token: string }).token;
    revokeCookie(token);
    const res = await app.inject({
      method: 'GET', url: '/api/config', headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(401);
  });

  it('bounces a revoked cookie from /auth/app/authorize to login', async () => {
    const cookie = await loginCookie();
    revokeCookie(cookie);
    const res = await app.inject({
      method: 'GET', url: authorizeUrl(), cookies: { portal_session: cookie },
    });
    expect(res.statusCode).toBe(302);
    expect(String(res.headers.location)).toMatch(/^\/\?next=/);
  });
});
