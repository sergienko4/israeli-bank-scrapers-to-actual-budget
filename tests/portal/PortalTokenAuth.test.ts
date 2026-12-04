import type { FastifyRequest } from 'fastify';
import { describe, expect, it } from 'vitest';

import { credentialFingerprint, type IPortalRuntime } from '../../src/Portal/PortalRuntime.js';
import { hashPassword } from '../../src/Portal/PortalPassword.js';
import { ACCESS_TTL_MS, COOKIE_TTL_MS, createSession } from '../../src/Portal/PortalSession.js';
import { bearerSessionOf, verifyToken } from '../../src/Portal/PortalTokenAuth.js';
import type SessionState from '../../src/Portal/SessionState.js';
import { fail, isFail, succeed } from '../../src/Types/Index.js';
import { fakePortalConfig, fakePortalRuntime } from '../helpers/portalFactories.js';

/**
 * Builds a request double carrying only the Authorization header the parser reads.
 * @param authorization - The Authorization header value, or undefined to omit it.
 * @returns A minimal FastifyRequest exposing the header.
 */
function reqWith(authorization?: string): FastifyRequest {
  const headers = authorization === undefined ? {} : { authorization };
  return { headers } as unknown as FastifyRequest;
}

/**
 * Signs a valid password-factor session token for a runtime.
 * @param rt - Runtime whose secret + credentials the token is bound to.
 * @returns A `payload.sig` token string.
 */
function tokenFor(rt: IPortalRuntime): string {
  const payload = {
    google: false,
    password: true,
    fingerprint: credentialFingerprint(rt),
    typ: 'access' as const,
  };
  return createSession(payload, rt.sessionSecret, ACCESS_TTL_MS);
}

/**
 * Signs a valid access token naming a refresh-token family.
 * @param rt - Runtime whose secret + credentials the token is bound to.
 * @param family - Family id the access token was minted from.
 * @returns A `payload.sig` token string carrying the family claim.
 */
function familyTokenFor(rt: IPortalRuntime, family: string): string {
  const payload = {
    google: false,
    password: true,
    fingerprint: credentialFingerprint(rt),
    typ: 'access' as const,
    family,
  };
  return createSession(payload, rt.sessionSecret, ACCESS_TTL_MS);
}

/**
 * Signs a valid cookie session token for a runtime.
 * @param rt - Runtime whose secret + credentials the token is bound to.
 * @returns A `payload.sig` token string minted for the cookie transport.
 */
function cookieTokenFor(rt: IPortalRuntime): string {
  const payload = {
    google: true,
    password: true,
    fingerprint: credentialFingerprint(rt),
    typ: 'cookie' as const,
  };
  return createSession(payload, rt.sessionSecret, COOKIE_TTL_MS);
}

describe('verifyToken', () => {
  it('accepts a token signed for the runtime', () => {
    const rt = fakePortalRuntime();
    const result = verifyToken(tokenFor(rt), rt, { expected: 'access' });
    expect(result.success).toBe(true);
    if (!isFail(result)) expect(result.data.password).toBe(true);
  });

  it('rejects a garbage token', () => {
    expect(isFail(verifyToken('not.a.token', fakePortalRuntime(), { expected: 'access' }))).toBe(true);
  });

  it('rejects a cookie session presented as an access token', () => {
    const rt = fakePortalRuntime();
    const result = verifyToken(cookieTokenFor(rt), rt, { expected: 'access' });
    expect(isFail(result)).toBe(true);
    if (isFail(result)) expect(result.message).toBe('Wrong token type');
  });

  it('rejects an access token presented as a cookie session', () => {
    const rt = fakePortalRuntime();
    const result = verifyToken(tokenFor(rt), rt, { expected: 'cookie' });
    expect(isFail(result)).toBe(true);
    if (isFail(result)) expect(result.message).toBe('Wrong token type');
  });

  it('rejects a token whose fingerprint no longer matches the credentials', () => {
    const rt = fakePortalRuntime();
    const token = tokenFor(rt);
    const rotated = fakePortalRuntime({
      portal: fakePortalConfig({ passwordHash: hashPassword('a-different-password') }),
    });
    const result = verifyToken(token, rotated, { expected: 'access' });
    expect(isFail(result)).toBe(true);
    if (isFail(result)) expect(result.message).toBe('Credentials changed');
  });

  it('accepts an access token whose family is live', () => {
    const rt = fakePortalRuntime();
    const result = verifyToken(familyTokenFor(rt, 'family-1'), rt, {
      expected: 'access', familyStatus: () => succeed(true),
    });
    expect(result.success).toBe(true);
  });

  it('rejects an access token whose family was revoked', () => {
    const rt = fakePortalRuntime();
    const result = verifyToken(familyTokenFor(rt, 'family-1'), rt, {
      expected: 'access', familyStatus: () => succeed(false),
    });
    expect(isFail(result)).toBe(true);
    if (isFail(result)) expect(result.message).toBe('Session family revoked');
  });

  it('rejects a family access token when no family checker is supplied', () => {
    const rt = fakePortalRuntime();
    const result = verifyToken(familyTokenFor(rt, 'family-1'), rt, { expected: 'access' });
    expect(isFail(result)).toBe(true);
    if (isFail(result)) expect(result.message).toBe('Session family unavailable');
  });

  it('fails closed when the family checker cannot read its store', () => {
    const rt = fakePortalRuntime();
    const result = verifyToken(familyTokenFor(rt, 'family-1'), rt, {
      expected: 'access', familyStatus: () => fail('App token store is damaged'),
    });
    expect(isFail(result)).toBe(true);
    if (isFail(result)) expect(result.message).toBe('App token store is damaged');
  });

  it('rejects a cookie whose durable state check fails', () => {
    const rt = fakePortalRuntime();
    const state = { check: () => fail('Session revoked') } as unknown as SessionState;
    const result = verifyToken(cookieTokenFor(rt), rt, { expected: 'cookie', state });
    expect(isFail(result)).toBe(true);
    if (isFail(result)) expect(result.message).toBe('Session revoked');
  });

  it('accepts a cookie whose durable state check succeeds', () => {
    const rt = fakePortalRuntime();
    const state = { check: () => succeed({ valid: true as const }) } as unknown as SessionState;
    const result = verifyToken(cookieTokenFor(rt), rt, { expected: 'cookie', state });
    expect(result.success).toBe(true);
  });
});

describe('bearerSessionOf', () => {
  it('reads a valid Bearer token', () => {
    const rt = fakePortalRuntime();
    const result = bearerSessionOf(reqWith(`Bearer ${tokenFor(rt)}`), rt);
    expect(result.success).toBe(true);
  });

  it('accepts a lowercase bearer scheme', () => {
    const rt = fakePortalRuntime();
    const result = bearerSessionOf(reqWith(`bearer ${tokenFor(rt)}`), rt);
    expect(result.success).toBe(true);
  });

  it('fails when the Authorization header is absent', () => {
    const result = bearerSessionOf(reqWith(), fakePortalRuntime());
    expect(isFail(result)).toBe(true);
    if (isFail(result)) expect(result.message).toBe('No bearer token');
  });

  it('fails on the wrong Authorization scheme', () => {
    const rt = fakePortalRuntime();
    const result = bearerSessionOf(reqWith(`Token ${tokenFor(rt)}`), rt);
    expect(isFail(result)).toBe(true);
    if (isFail(result)) expect(result.message).toBe('No bearer token');
  });

  it('fails when the scheme carries no token', () => {
    const result = bearerSessionOf(reqWith('Bearer'), fakePortalRuntime());
    expect(isFail(result)).toBe(true);
  });

  it('fails on a well-formed header carrying a garbage token', () => {
    const result = bearerSessionOf(reqWith('Bearer not.a.token'), fakePortalRuntime());
    expect(isFail(result)).toBe(true);
  });

  it('fails when the header carries a cookie session instead of an access token', () => {
    const rt = fakePortalRuntime();
    const result = bearerSessionOf(reqWith(`Bearer ${cookieTokenFor(rt)}`), rt);
    expect(isFail(result)).toBe(true);
    if (isFail(result)) expect(result.message).toBe('Wrong token type');
  });
});
