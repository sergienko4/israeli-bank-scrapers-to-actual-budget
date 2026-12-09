/**
 * Every page and route answer of the portal forbids any page from framing it,
 * by both standard headers. A page on another port of the portal's host is
 * same-site, so the browser sends the session cookie into its frame and
 * SameSite cannot stop a clickjacking overlay; only the portal's own headers
 * can.
 */

import { rmSync } from 'node:fs';

import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import PortalConfigStore from '../../src/Portal/PortalConfigStore.js';
import { LOGIN_MAX } from '../../src/Portal/PortalRateLimit.js';
import forbidFraming from '../../src/Portal/PortalSecurityHeaders.js';
import { buildPortal } from '../../src/Portal/PortalServer.js';
import { fakeImporterConfig } from '../helpers/factories.js';
import { fakePortalConfig, fakePortalRuntime, PORTAL_TEST_PASSWORD, seedConfigDir } from '../helpers/portalFactories.js';

const APP_REDIRECT = 'bankimporter://auth';
const APP_CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const NO_FRAMING = "frame-ancestors 'none'";

let app: FastifyInstance;
let dir: string;

/**
 * Asserts a response forbids every page, its own origin included, from framing
 * it. The portal sets no policy of its own, so the frame policy must be the
 * whole Content-Security-Policy.
 * @param res - Inject response.
 * @param label - Names the request in a failure.
 */
function expectNoFraming(res: LightMyRequestResponse, label: string): void {
  expect(res.headers['x-frame-options'], label).toBe('DENY');
  expect(res.headers['content-security-policy'], label).toBe(NO_FRAMING);
}

/**
 * Builds the query of an app sign-in the operator has not approved yet.
 * @returns The `/auth/app/authorize` query string.
 */
function authorizeQuery(): string {
  return new URLSearchParams({
    redirect_uri: APP_REDIRECT, code_challenge: APP_CHALLENGE,
    code_challenge_method: 'S256', state: 's1', device_name: 'Phone',
  }).toString();
}

/**
 * Logs in with the seeded portal password.
 * @returns The portal_session cookie value.
 */
async function loginCookie(): Promise<string> {
  const res = await app.inject({
    method: 'POST', url: '/auth/login', payload: { password: PORTAL_TEST_PASSWORD },
  });
  expect(res.statusCode).toBe(200);
  return res.cookies[0].value;
}

describe('portal frame policy, through the portal', () => {
  beforeEach(async () => {
    const portal = fakePortalConfig({ app: { enabled: true, redirectUris: [APP_REDIRECT] } });
    const seed = seedConfigDir(fakeImporterConfig({ portal }));
    dir = seed.dir;
    app = await buildPortal(fakePortalRuntime({ portal }), new PortalConfigStore(seed.path));
  });
  afterEach(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });

  it.each([
    ['/', 200],
    ['/index.html', 200],
    ['/approve.html', 200],
    ['/settings', 200],
    ['/?next=%2Fauth%2Fapp%2Fauthorize', 200],
    ['/app.js', 200],
    ['/style.css', 200],
    ['/auth/status', 200],
    ['/api/status', 401],
    ['/api', 404],
    ['/missing.css', 404],
  ])('forbids framing GET %s (answers %i)', async (url, status) => {
    const res = await app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(status);
    expectNoFraming(res, url);
  });

  it('forbids framing both app sign-in redirects and a signed-in API answer', async () => {
    const authorize = `/auth/app/authorize?${authorizeQuery()}`;
    const bounce = await app.inject({ method: 'GET', url: authorize });
    const cookie = await loginCookie();
    const status = await app.inject({ method: 'GET', url: '/api/status', cookies: { portal_session: cookie } });
    const ask = await app.inject({ method: 'GET', url: authorize, cookies: { portal_session: cookie } });
    expect(String(bounce.headers.location)).toMatch(/^\/\?next=/);
    expect(status.statusCode).toBe(200);
    expect(String(ask.headers.location)).toMatch(/^\/approve\.html\?/);
    expectNoFraming(bounce, 'login redirect');
    expectNoFraming(status, 'signed-in /api/status');
    expectNoFraming(ask, 'approval redirect');
  });

  it('forbids framing the answers to refused bodies', async () => {
    const json = { 'content-type': 'application/json' };
    const notJson = await app.inject({
      method: 'POST', url: '/auth/app/revoke', headers: json, payload: '{not json',
    });
    const tooLarge = await app.inject({
      method: 'POST', url: '/auth/app/revoke', headers: json,
      payload: JSON.stringify({ refreshToken: 'x'.repeat(2 * 1024 * 1024) }),
    });
    expect([notJson.statusCode, tooLarge.statusCode]).toEqual([400, 413]);
    expectNoFraming(notJson, 'not JSON');
    expectNoFraming(tooLarge, 'too large');
  });

  it('forbids framing a rate-limited answer', async () => {
    const attempt = { method: 'POST' as const, url: '/auth/login', payload: { password: 'nope' } };
    for (let sent = 0; sent < LOGIN_MAX; sent++) await app.inject(attempt);
    const res = await app.inject(attempt);
    expect(res.statusCode).toBe(429);
    expectNoFraming(res, 'rate limited');
  });

  it('forbids framing a server error', async () => {
    const cookie = await loginCookie();
    const masked = await app.inject({ method: 'GET', url: '/api/config', cookies: { portal_session: cookie } });
    rmSync(dir, { recursive: true, force: true });
    const res = await app.inject({
      method: 'PUT', url: '/api/config', cookies: { portal_session: cookie }, payload: masked.json(),
    });
    expect(res.statusCode).toBe(500);
    expectNoFraming(res, 'server error');
  });
});

/**
 * Answers one request from a bare app whose route sets its own headers before
 * the frame policy runs.
 * @param headers - Headers the route sets.
 * @returns The answer as the client sees it.
 */
async function answerWith(headers: Record<string, string | string[]>): Promise<LightMyRequestResponse> {
  const bare = Fastify({ logger: false });
  bare.addHook('onSend', forbidFraming);
  bare.get('/', (_req, reply) => reply.headers(headers).send('ok'));
  const res = await bare.inject({ method: 'GET', url: '/' });
  await bare.close();
  return res;
}

describe('portal frame policy, added to a route\'s own headers', () => {
  it.each([
    [
      'a policy list that lets any page frame it',
      "default-src 'self', frame-ancestors *",
      ["default-src 'self', frame-ancestors *", NO_FRAMING],
    ],
    ['several policies', ['frame-ancestors *', "img-src 'self'"], ['frame-ancestors *', "img-src 'self'", NO_FRAMING]],
    ['the frame policy itself', NO_FRAMING, NO_FRAMING],
  ])('keeps %s and sends the frame policy once after it', async (_name, policy, expected) => {
    const res = await answerWith({ 'content-security-policy': policy });
    expect(res.headers['content-security-policy']).toEqual(expected);
  });

  it('overrides a route that lets its own origin frame it', async () => {
    const res = await answerWith({ 'x-frame-options': 'SAMEORIGIN' });
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['content-security-policy']).toBe(NO_FRAMING);
  });
});
