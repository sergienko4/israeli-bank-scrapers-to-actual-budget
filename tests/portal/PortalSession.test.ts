import { createHmac } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { isFail, isSuccess } from '../../src/Types/Index.js';
import {
  ACCESS_TTL_MS, COOKIE_TTL_MS, createSession, readSession, readSessionIgnoringExpiry,
} from '../../src/Portal/PortalSession.js';

const SECRET = 'portal-test-secret';
const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;

describe('PortalSession', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  describe('createSession', () => {
    it('returns a payload.sig token honouring the 12h TTL', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const before = Date.now();
      const token = createSession({ email: 'a@b.com', google: true, password: false, fingerprint: 'fp', typ: 'cookie' }, SECRET, COOKIE_TTL_MS);
      const [body, sig] = token.split('.');
      expect(body).toBeTruthy();
      expect(sig).toMatch(/^[0-9a-f]{64}$/);
      const result = readSession(token, SECRET);
      if (!isSuccess(result)) throw new Error(result.message);
      expect(result.data.email).toBe('a@b.com');
      expect(result.data.google).toBe(true);
      expect(result.data.typ).toBe('cookie');
      expect(result.data.expires).toBe(before + TWELVE_HOURS_MS);
    });

    it('honours the shorter access-token TTL', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const before = Date.now();
      const token = createSession({ google: true, password: true, fingerprint: 'fp', typ: 'access' }, SECRET, ACCESS_TTL_MS);
      const result = readSession(token, SECRET);
      if (!isSuccess(result)) throw new Error(result.message);
      expect(result.data.typ).toBe('access');
      expect(result.data.expires).toBe(before + ACCESS_TTL_MS);
    });

    it('counts expiry from an issue time already past', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const issuedAt = Date.now() - 60_000;
      const token = createSession(
        { google: true, password: true, fingerprint: 'fp', typ: 'access' },
        SECRET, { ttlMs: ACCESS_TTL_MS, issuedAt },
      );
      const result = readSession(token, SECRET);
      if (!isSuccess(result)) throw new Error(result.message);
      expect(result.data.expires).toBe(issuedAt + ACCESS_TTL_MS);
    });

    it.each([
      ['a minute', 60_000],
      ['a month', 30 * 24 * 60 * 60 * 1000],
    ])('stamps an issue time %s ahead of the clock without lengthening the token', (_label, ahead) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const before = Date.now();
      const issuedAt = before + ahead;
      const token = createSession(
        { google: true, password: true, fingerprint: 'fp', typ: 'access' },
        SECRET, { ttlMs: ACCESS_TTL_MS, issuedAt },
      );
      const result = readSession(token, SECRET);
      if (!isSuccess(result)) throw new Error(result.message);
      expect(result.data.iat).toBe(issuedAt);
      expect(result.data.expires).toBe(before + ACCESS_TTL_MS);
    });

    it('defaults iat to creation time and gives each token a unique jti', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const before = Date.now();
      const payload = {
        google: true, password: true, fingerprint: 'fp', typ: 'access' as const,
      };
      const numeric = readSession(
        createSession(payload, SECRET, ACCESS_TTL_MS), SECRET,
      );
      const object = readSession(
        createSession(payload, SECRET, { ttlMs: ACCESS_TTL_MS }), SECRET,
      );
      if (!isSuccess(numeric) || !isSuccess(object)) {
        throw new Error('expected both tokens to parse');
      }
      expect(numeric.data.iat).toBe(before);
      expect(object.data.iat).toBe(before);
      expect(numeric.data.jti).toMatch(/^[0-9a-f-]{36}$/i);
      expect(object.data.jti).toMatch(/^[0-9a-f-]{36}$/i);
      expect(numeric.data.jti).not.toBe(object.data.jti);
      expect(numeric.data.expires).toBe(before + ACCESS_TTL_MS);
      expect(object.data.expires).toBe(before + ACCESS_TTL_MS);
    });
  });

  describe('readSession', () => {
    it('succeeds for a freshly created token', () => {
      const token = createSession({ google: false, password: true, fingerprint: 'fp', typ: 'cookie' }, SECRET, COOKIE_TTL_MS);
      expect(isSuccess(readSession(token, SECRET))).toBe(true);
    });

    it('fails on a malformed token', () => {
      const result = readSession('no-dot-here', SECRET);
      expect(isFail(result)).toBe(true);
      if (isFail(result)) expect(result.message).toMatch(/Malformed/);
    });

    it('fails when the signature does not match', () => {
      const token = createSession({ google: false, password: true, fingerprint: 'fp', typ: 'cookie' }, SECRET, COOKIE_TTL_MS);
      const tampered = readSession(token, 'different-secret');
      expect(isFail(tampered)).toBe(true);
      if (isFail(tampered)) expect(tampered.message).toMatch(/Bad signature/);
    });

    it('fails (without throwing) on a validly-signed token whose body is not JSON', () => {
      const body = Buffer.from('not-json{').toString('base64url');
      const sig = createHmac('sha256', SECRET).update(body).digest('hex');
      const result = readSession(`${body}.${sig}`, SECRET);
      expect(isFail(result)).toBe(true);
      if (isFail(result)) expect(result.message).toMatch(/Malformed/);
    });

    it('fails on a validly-signed token whose payload shape is invalid', () => {
      const body = Buffer.from(JSON.stringify({ foo: 'bar' })).toString('base64url');
      const sig = createHmac('sha256', SECRET).update(body).digest('hex');
      const result = readSession(`${body}.${sig}`, SECRET);
      expect(isFail(result)).toBe(true);
      if (isFail(result)) expect(result.message).toMatch(/Malformed/);
    });

    it('rejects a validly-signed token that carries no credential fingerprint', () => {
      const stale = { google: false, password: true, expires: Date.now() + 1000, typ: 'cookie' };
      const body = Buffer.from(JSON.stringify(stale)).toString('base64url');
      const sig = createHmac('sha256', SECRET).update(body).digest('hex');
      const result = readSession(`${body}.${sig}`, SECRET);
      expect(isFail(result)).toBe(true);
      if (isFail(result)) expect(result.message).toMatch(/Malformed/);
    });

    it('rejects a validly-signed token minted before the transport claim existed', () => {
      const legacy = { google: true, password: true, expires: Date.now() + 1000, fingerprint: 'fp' };
      const body = Buffer.from(JSON.stringify(legacy)).toString('base64url');
      const sig = createHmac('sha256', SECRET).update(body).digest('hex');
      const result = readSession(`${body}.${sig}`, SECRET);
      expect(isFail(result)).toBe(true);
      if (isFail(result)) expect(result.message).toMatch(/Malformed/);
    });

    it('rejects a validly-signed token carrying an unknown transport', () => {
      const forged = { google: true, password: true, expires: Date.now() + 1000, fingerprint: 'fp', typ: 'refresh' };
      const body = Buffer.from(JSON.stringify(forged)).toString('base64url');
      const sig = createHmac('sha256', SECRET).update(body).digest('hex');
      const result = readSession(`${body}.${sig}`, SECRET);
      expect(isFail(result)).toBe(true);
      if (isFail(result)) expect(result.message).toMatch(/Malformed/);
    });

    it('fails once the 12h TTL has elapsed', () => {
      const token = createSession({ google: true, password: true, fingerprint: 'fp', typ: 'cookie' }, SECRET, COOKIE_TTL_MS);
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + TWELVE_HOURS_MS + 1000);
      const result = readSession(token, SECRET);
      expect(isFail(result)).toBe(true);
      if (isFail(result)) expect(result.message).toMatch(/expired/);
    });
  });

  describe('readSessionIgnoringExpiry', () => {
    const claims = { google: false, password: true, fingerprint: 'fp', typ: 'cookie' } as const;

    it('reads an expired token whose signature is valid', () => {
      const token = createSession(claims, SECRET, COOKIE_TTL_MS);
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + TWELVE_HOURS_MS + 1000);
      expect(isFail(readSession(token, SECRET))).toBe(true);
      const result = readSessionIgnoringExpiry(token, SECRET);
      expect(isSuccess(result) && result.data.fingerprint).toBe('fp');
    });

    it('still rejects a token signed with another secret', () => {
      const token = createSession(claims, 'another-portal-secret', COOKIE_TTL_MS);
      expect(isFail(readSessionIgnoringExpiry(token, SECRET))).toBe(true);
    });
  });
});
