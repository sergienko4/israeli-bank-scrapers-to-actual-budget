import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  credentialFingerprint, isLegacyProxyHopCount, isNonLoopbackHost, isPortalEnabled, isRejectedProxyConfig,
  isSessionSecretWeak,
  portalAuthConfigError, portalBootBlocker, portalCookieOptions, resolvePortalRuntime, resolveSecureCookies,
  resolveTrustProxy,
} from '../../src/Portal/PortalRuntime.js';
import type { PortalAuthMode } from '../../src/Types/Index.js';
import { fakeImporterConfig } from '../helpers/factories.js';
import { fakeGoogleConfig, fakePortalConfig, fakePortalRuntime } from '../helpers/portalFactories.js';

const ENV_KEYS = ['PORTAL_ENABLED', 'PORTAL_HOST', 'PORTAL_PORT', 'PORTAL_SECURE_COOKIES', 'PORTAL_TRUST_PROXY'] as const;
const saved: Record<string, string | undefined> = {};

describe('PortalRuntime', () => {
  beforeEach(() => { for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; } });
  afterEach(() => {
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  describe('resolveTrustProxy', () => {
    it('trusts nothing when the env var is unset', () => {
      expect(resolveTrustProxy()).toBe(false);
    });

    it('trusts a named subnet the proxy connects from', () => {
      process.env.PORTAL_TRUST_PROXY = 'loopback';
      expect(resolveTrustProxy()).toEqual(['loopback']);
    });

    it('trusts a single proxy address', () => {
      process.env.PORTAL_TRUST_PROXY = '10.0.0.4';
      expect(resolveTrustProxy()).toEqual(['10.0.0.4']);
    });

    it('trusts a CIDR range of proxies', () => {
      process.env.PORTAL_TRUST_PROXY = '10.0.0.0/8';
      expect(resolveTrustProxy()).toEqual(['10.0.0.0/8']);
    });

    it('trusts every address in a comma-separated list', () => {
      process.env.PORTAL_TRUST_PROXY = 'loopback, 10.0.0.0/8 ,fd00::/8';
      expect(resolveTrustProxy()).toEqual(['loopback', '10.0.0.0/8', 'fd00::/8']);
    });

    it('refuses to trust every hop, however plainly it is asked', () => {
      process.env.PORTAL_TRUST_PROXY = 'true';
      expect(resolveTrustProxy()).toBe(false);
    });

    it('falls back to trusting nothing on an unparseable value', () => {
      process.env.PORTAL_TRUST_PROXY = 'yes-please';
      expect(resolveTrustProxy()).toBe(false);
    });

    // Fastify 5.12.1 removed the hop count (GHSA-3m5p-2c4r-xxw2): it matched
    // every connection, so anyone reaching the origin directly could forge
    // X-Forwarded-For. Accepting it again would silently reopen that hole.
    it('refuses a bare proxy hop count', () => {
      process.env.PORTAL_TRUST_PROXY = '1';
      expect(resolveTrustProxy()).toBe(false);
      process.env.PORTAL_TRUST_PROXY = '2';
      expect(resolveTrustProxy()).toBe(false);
    });

    it('refuses a CIDR whose prefix is out of range for its family', () => {
      process.env.PORTAL_TRUST_PROXY = '10.0.0.0/33';
      expect(resolveTrustProxy()).toBe(false);
    });

    it('refuses the whole list when any entry is not an address', () => {
      process.env.PORTAL_TRUST_PROXY = 'loopback,not-an-address';
      expect(resolveTrustProxy()).toBe(false);
    });

    // An empty member names nothing, so dropping it can only shrink the trust
    // set, never widen it. Rejecting the value outright would turn a trailing
    // comma or an unset interpolated variable into a silent loss of per-caller
    // rate limits — a worse outcome than tolerating the typo.
    it('tolerates empty members without widening trust', () => {
      process.env.PORTAL_TRUST_PROXY = 'loopback,';
      expect(resolveTrustProxy()).toEqual(['loopback']);
      process.env.PORTAL_TRUST_PROXY = ',loopback,,uniquelocal';
      expect(resolveTrustProxy()).toEqual(['loopback', 'uniquelocal']);
    });

    it('refuses a signed hop count', () => {
      process.env.PORTAL_TRUST_PROXY = '-1';
      expect(resolveTrustProxy()).toBe(false);
    });

    it('carries the resolved proxy addresses into the portal runtime', () => {
      process.env.PORTAL_TRUST_PROXY = 'loopback';
      const config = fakeImporterConfig({ portal: fakePortalConfig() });
      expect(resolvePortalRuntime(config).trustProxy).toEqual(['loopback']);
    });
  });

  describe('isLegacyProxyHopCount', () => {
    it('spots a hop count left over from before Fastify 5.12.1', () => {
      process.env.PORTAL_TRUST_PROXY = '1';
      expect(isLegacyProxyHopCount()).toBe(true);
    });

    it('is quiet for an address value', () => {
      process.env.PORTAL_TRUST_PROXY = 'loopback';
      expect(isLegacyProxyHopCount()).toBe(false);
    });

    it('is quiet when nothing is configured', () => {
      expect(isLegacyProxyHopCount()).toBe(false);
    });

    it('spots a signed hop count', () => {
      process.env.PORTAL_TRUST_PROXY = '+1';
      expect(isLegacyProxyHopCount()).toBe(true);
    });
  });

  describe('isRejectedProxyConfig', () => {
    it('reports a supplied value that could not be honoured', () => {
      process.env.PORTAL_TRUST_PROXY = 'not-an-address';
      expect(isRejectedProxyConfig()).toBe(true);
    });

    it('stays silent when nothing was supplied', () => {
      expect(isRejectedProxyConfig()).toBe(false);
    });

    it('stays silent when the value was honoured', () => {
      process.env.PORTAL_TRUST_PROXY = 'loopback';
      expect(isRejectedProxyConfig()).toBe(false);
    });
  });

  describe('isPortalEnabled', () => {
    it('is true when PORTAL_ENABLED=true', () => {
      process.env.PORTAL_ENABLED = 'true';
      expect(isPortalEnabled(fakeImporterConfig())).toBe(true);
    });

    it('is true when config.portal.enabled is true', () => {
      expect(isPortalEnabled(fakeImporterConfig({ portal: { enabled: true } }))).toBe(true);
    });

    it('is false with no env and disabled config', () => {
      expect(isPortalEnabled(fakeImporterConfig())).toBe(false);
    });

    it('lets PORTAL_ENABLED=false override an enabled config (env wins)', () => {
      process.env.PORTAL_ENABLED = 'false';
      expect(isPortalEnabled(fakeImporterConfig({ portal: { enabled: true } }))).toBe(false);
    });

    it('lets PORTAL_ENABLED=true override a disabled config (env wins)', () => {
      process.env.PORTAL_ENABLED = 'true';
      expect(isPortalEnabled(fakeImporterConfig({ portal: { enabled: false } }))).toBe(true);
    });
  });

  describe('resolvePortalRuntime', () => {
    it('applies safe defaults when portal is absent', () => {
      const rt = resolvePortalRuntime(fakeImporterConfig());
      expect(rt.host).toBe('127.0.0.1');
      expect(rt.port).toBe(8080);
      expect(rt.authMode).toBe('password');
      expect(rt.sessionSecret).toBe('');
    });

    it('treats blank PORTAL_HOST/PORTAL_PORT env as unset so config wins', () => {
      process.env.PORTAL_HOST = '   ';
      process.env.PORTAL_PORT = '';
      const config = fakeImporterConfig({ portal: { enabled: true, host: '0.0.0.0', port: 9999 } });
      const rt = resolvePortalRuntime(config);
      expect(rt.host).toBe('0.0.0.0');
      expect(rt.port).toBe(9999);
    });

    it('treats whitespace-only PORTAL_PORT env as unset so config wins', () => {
      process.env.PORTAL_PORT = '   ';
      const config = fakeImporterConfig({ portal: { enabled: true, host: '0.0.0.0', port: 9999 } });
      const rt = resolvePortalRuntime(config);
      expect(rt.host).toBe('0.0.0.0');
      expect(rt.port).toBe(9999);
    });

    it('falls back to the loopback default when the config host is blank', () => {
      const config = fakeImporterConfig({ portal: { enabled: true, host: '   ', port: 9999 } });
      const rt = resolvePortalRuntime(config);
      expect(rt.host).toBe('127.0.0.1');
      expect(rt.port).toBe(9999);
    });

    it('honours config values', () => {
      const config = fakeImporterConfig({
        portal: { enabled: true, host: '0.0.0.0', port: 9999, authMode: 'both', sessionSecret: 's3cret' },
      });
      const rt = resolvePortalRuntime(config);
      expect(rt).toMatchObject({ host: '0.0.0.0', port: 9999, authMode: 'both', sessionSecret: 's3cret' });
    });

    it('lets env override host and port', () => {
      process.env.PORTAL_HOST = '10.0.0.5';
      process.env.PORTAL_PORT = '3000';
      const rt = resolvePortalRuntime(fakeImporterConfig({ portal: { enabled: true, host: '0.0.0.0', port: 9999 } }));
      expect(rt.host).toBe('10.0.0.5');
      expect(rt.port).toBe(3000);
    });

    it('falls back to the default port when the value is non-numeric', () => {
      process.env.PORTAL_PORT = 'not-a-number';
      expect(resolvePortalRuntime(fakeImporterConfig()).port).toBe(8080);
    });

    it('falls back to the default port when the configured port exceeds 65535', () => {
      const config = fakeImporterConfig({ portal: { enabled: true, port: 70000 } });
      expect(resolvePortalRuntime(config).port).toBe(8080);
    });

    it('falls back to the default port when the configured port has no number form', () => {
      const port = JSON.parse('{"toString": null}') as number;
      const config = fakeImporterConfig({ portal: { enabled: true, port } });
      expect(resolvePortalRuntime(config).port).toBe(8080);
    });

    it('coerces an unknown auth mode to password', () => {
      const config = fakeImporterConfig({ portal: { enabled: true, authMode: 'bogus' as PortalAuthMode } });
      expect(resolvePortalRuntime(config).authMode).toBe('password');
    });
  });

  describe('isSessionSecretWeak', () => {
    it('flags empty, too-short, and known placeholder secrets', () => {
      expect(isSessionSecretWeak('')).toBe(true);
      expect(isSessionSecretWeak('short')).toBe(true);
      expect(isSessionSecretWeak('change-me-portal-secret')).toBe(true);
      // Public example placeholder: must stay rejected even after the example is replaced.
      expect(isSessionSecretWeak('long_random_string_for_cookie_signing')).toBe(true);
    });

    it('accepts a sufficiently long, non-placeholder secret', () => {
      expect(isSessionSecretWeak('a-strong-session-secret')).toBe(false);
    });
  });

  describe('isNonLoopbackHost', () => {
    it('is false for loopback hosts that stay on the local machine', () => {
      expect(isNonLoopbackHost('127.0.0.1')).toBe(false);
      expect(isNonLoopbackHost('::1')).toBe(false);
      expect(isNonLoopbackHost('localhost')).toBe(false);
    });

    it('is true for network-exposed bind hosts', () => {
      expect(isNonLoopbackHost('0.0.0.0')).toBe(true);
      expect(isNonLoopbackHost('10.0.0.5')).toBe(true);
    });
  });

  describe('resolveSecureCookies', () => {
    it('defaults to false and honours the config flag', () => {
      expect(resolveSecureCookies({ enabled: true })).toBe(false);
      expect(resolveSecureCookies({ enabled: true, secureCookies: true })).toBe(true);
    });

    it('lets PORTAL_SECURE_COOKIES env override the config flag', () => {
      process.env.PORTAL_SECURE_COOKIES = 'true';
      expect(resolveSecureCookies({ enabled: true })).toBe(true);
      process.env.PORTAL_SECURE_COOKIES = 'false';
      expect(resolveSecureCookies({ enabled: true, secureCookies: true })).toBe(false);
    });

    it('is surfaced on the resolved runtime', () => {
      process.env.PORTAL_SECURE_COOKIES = 'true';
      expect(resolvePortalRuntime(fakeImporterConfig()).secureCookies).toBe(true);
    });
  });

  describe('portalCookieOptions', () => {
    it('marks cookies Secure per the runtime and omits maxAge by default', () => {
      const secure = portalCookieOptions(fakePortalRuntime({ secureCookies: true }));
      expect(secure).toEqual({ path: '/', httpOnly: true, sameSite: 'lax', secure: true });
    });

    it('includes maxAge when provided and reflects an insecure runtime', () => {
      const opts = portalCookieOptions(fakePortalRuntime({ secureCookies: false }), 600);
      expect(opts).toEqual({ path: '/', httpOnly: true, sameSite: 'lax', secure: false, maxAge: 600 });
    });
  });

  describe('portalAuthConfigError', () => {
    it('returns empty when password mode has a passwordHash', () => {
      const rt = fakePortalRuntime({ authMode: 'password', portal: fakePortalConfig({ authMode: 'password' }) });
      expect(portalAuthConfigError(rt)).toBe('');
    });

    it('flags password/both mode that has no passwordHash', () => {
      const portal = fakePortalConfig({ authMode: 'both', passwordHash: undefined });
      expect(portalAuthConfigError(fakePortalRuntime({ authMode: 'both', portal }))).toMatch(/passwordHash/);
    });

    it('flags password/both mode whose passwordHash is plaintext, not an encoded scrypt hash', () => {
      const portal = fakePortalConfig({ authMode: 'password', passwordHash: 'plaintext-never-matches' });
      expect(portalAuthConfigError(fakePortalRuntime({ authMode: 'password', portal }))).toMatch(/scrypt|passwordHash/);
    });

    it('flags google/both mode with an incomplete google client', () => {
      const portal = fakePortalConfig({ authMode: 'google', google: undefined });
      expect(portalAuthConfigError(fakePortalRuntime({ authMode: 'google', portal }))).toMatch(/google/);
    });

    it('flags google/both mode whose google client has no allowedEmails', () => {
      const portal = fakePortalConfig({ authMode: 'google', google: fakeGoogleConfig({ allowedEmails: [] }) });
      expect(portalAuthConfigError(fakePortalRuntime({ authMode: 'google', portal }))).toMatch(/allowedEmails/);
    });

    it('flags google/both mode whose google fields are whitespace-only', () => {
      const google = fakeGoogleConfig({ clientId: '   ', clientSecret: ' ', redirectUri: '\t' });
      const portal = fakePortalConfig({ authMode: 'google', google });
      expect(portalAuthConfigError(fakePortalRuntime({ authMode: 'google', portal }))).toMatch(/google/);
    });

    it('flags google/both mode whose allowedEmails entries are all blank', () => {
      const portal = fakePortalConfig({ authMode: 'google', google: fakeGoogleConfig({ allowedEmails: ['  ', '\t'] }) });
      expect(portalAuthConfigError(fakePortalRuntime({ authMode: 'google', portal }))).toMatch(/allowedEmails/);
    });

    it('accepts google/both mode when a real allowedEmails entry sits beside blank ones', () => {
      const portal = fakePortalConfig({ authMode: 'both', google: fakeGoogleConfig({ allowedEmails: ['  ', 'allowed@example.com'] }) });
      expect(portalAuthConfigError(fakePortalRuntime({ authMode: 'both', portal }))).toBe('');
    });

    it('returns empty when both mode has a password and a complete google client', () => {
      const portal = fakePortalConfig({ authMode: 'both', google: fakeGoogleConfig() });
      expect(portalAuthConfigError(fakePortalRuntime({ authMode: 'both', portal }))).toBe('');
    });
  });

  describe('portalBootBlocker', () => {
    it('blocks a weak session secret', () => {
      const portal = fakePortalConfig({ sessionSecret: 'weak' });
      expect(portalBootBlocker(fakePortalRuntime({ sessionSecret: 'weak', portal }))).toMatch(/sessionSecret/);
    });

    it('returns empty when the runtime is fully configured', () => {
      expect(portalBootBlocker(fakePortalRuntime())).toBe('');
    });
  });

  describe('credentialFingerprint', () => {
    const FIXED_HASH = 'scrypt$fixed-salt$fixed-hash';

    it('is stable for the same credentials', () => {
      const rt = fakePortalRuntime();
      expect(credentialFingerprint(rt)).toBe(credentialFingerprint(rt));
    });

    it('changes when the password hash rotates', () => {
      const before = fakePortalConfig({ passwordHash: FIXED_HASH });
      const after = fakePortalConfig({ passwordHash: 'scrypt$fixed-salt$rotated' });
      expect(credentialFingerprint(fakePortalRuntime({ portal: after })))
        .not.toBe(credentialFingerprint(fakePortalRuntime({ portal: before })));
    });

    it('changes when the Google allow-list changes', () => {
      const base = fakePortalConfig({ passwordHash: FIXED_HASH, google: fakeGoogleConfig({ allowedEmails: ['a@x.com'] }) });
      const widened = fakePortalConfig({ passwordHash: FIXED_HASH, google: fakeGoogleConfig({ allowedEmails: ['a@x.com', 'b@x.com'] }) });
      expect(credentialFingerprint(fakePortalRuntime({ portal: widened })))
        .not.toBe(credentialFingerprint(fakePortalRuntime({ portal: base })));
    });

    it('ignores the order of the allow-list', () => {
      const forward = fakePortalConfig({ passwordHash: FIXED_HASH, google: fakeGoogleConfig({ allowedEmails: ['a@x.com', 'b@x.com'] }) });
      const reversed = fakePortalConfig({ passwordHash: FIXED_HASH, google: fakeGoogleConfig({ allowedEmails: ['b@x.com', 'a@x.com'] }) });
      expect(credentialFingerprint(fakePortalRuntime({ portal: forward })))
        .toBe(credentialFingerprint(fakePortalRuntime({ portal: reversed })));
    });
  });
});
