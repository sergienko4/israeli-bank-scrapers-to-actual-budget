/**
 * Portal config resolution: applies defaults + env overrides and decides
 * whether the portal should boot. Secrets/settings come from IImporterConfig
 * (merged config.json + credentials.json); env wins for host/port/enabled.
 */

import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';

import type { IImporterConfig, IPortalConfig, IPortalGoogleConfig, PortalAuthMode } from '../Types/Index.js';
import { PORTAL_AUTH_MODES } from '../Types/Index.js';
import type { IPortalAppRuntime } from './PortalAppConfig.js';
import { resolvePortalApp } from './PortalAppConfig.js';
import { isEncodedHash } from './PortalPassword.js';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8080;
const MAX_PORT = 65535;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const MIN_SECRET_LENGTH = 16;
const KNOWN_WEAK_SECRETS = new Set([
  'change-me-portal-secret',
  'long_random_string_for_cookie_signing',
]);
const PROXY_SUBNET_NAMES = new Set(['loopback', 'linklocal', 'uniquelocal']);
const IPV4_BITS = 32;
const IPV6_BITS = 128;
const IPV6_FAMILY = 6;

/**
 * Values Fastify accepts for `trustProxy` that decide trust by inspecting the
 * connecting address.
 *
 * Deliberately excludes the bare hop count: Fastify removed it in 5.12.1
 * because it matched every connection regardless of who opened it
 * (GHSA-3m5p-2c4r-xxw2).
 */
export type PortalTrustProxy = boolean | string | string[];

/** Fully-resolved portal runtime settings. */
export interface IPortalRuntime {
  host: string;
  port: number;
  authMode: PortalAuthMode;
  sessionSecret: string;
  secureCookies: boolean;
  trustProxy: PortalTrustProxy;
  app: IPortalAppRuntime;
  portal: IPortalConfig;
}

/** Resolves the current per-request portal runtime (live auth mode + creds). */
export type RuntimeAccessor = () => IPortalRuntime;

/** Cookie attributes shared by every portal cookie. */
export interface ICookieOptions {
  path: string;
  httpOnly: true;
  sameSite: 'lax';
  secure: boolean;
  maxAge?: number;
}

/**
 * Builds cookie attributes for portal cookies, marking them Secure when the
 * runtime requires it (HTTPS deployments behind a TLS-terminating proxy).
 * @param rt - Resolved portal runtime.
 * @param maxAge - Optional max-age in seconds (omitted for session cookies).
 * @returns Cookie options carrying the resolved Secure flag.
 */
export function portalCookieOptions(rt: IPortalRuntime, maxAge?: number): ICookieOptions {
  const base: ICookieOptions = {
    path: '/', httpOnly: true, sameSite: 'lax', secure: rt.secureCookies,
  };
  return maxAge === undefined ? base : { ...base, maxAge };
}

/**
 * Returns whether the portal should boot. `PORTAL_ENABLED` is a full override:
 * its `true`/`false` value wins over `config.portal.enabled` in both directions,
 * so an operator can force the portal on, or force a config-enabled portal off,
 * without editing config files.
 * @param config - Merged importer config.
 * @returns True when the portal should start.
 */
export function isPortalEnabled(config: IImporterConfig): boolean {
  if (process.env.PORTAL_ENABLED === 'true') return true;
  if (process.env.PORTAL_ENABLED === 'false') return false;
  return config.portal?.enabled === true;
}

/**
 * Reads a port as a number. JSON can hold a value with no number form, such
 * as an object whose `toString` is not a function; `Number` throws on it, so
 * such a value reads as not a number and the port falls back to the default.
 * @param value - Raw port from env (string) or config (number), possibly unset.
 * @returns The port as a number; NaN when it has no number form.
 */
function portNumber(value?: string | number): number {
  try {
    return Number(value);
  } catch {
    return Number.NaN;
  }
}

/**
 * Coerces an env/config port into a valid listen port in [1, 65535], else the
 * default. An out-of-range value (0, negative, non-integer, or above 65535)
 * would otherwise make `app.listen` throw a RangeError at boot, so it falls
 * back to {@link DEFAULT_PORT}.
 * @param value - Raw port from env (string) or config (number), possibly unset.
 * @returns A valid listen port, falling back to {@link DEFAULT_PORT}.
 */
function normalizePort(value?: string | number): number {
  const port = portNumber(value);
  return Number.isInteger(port) && port > 0 && port <= MAX_PORT ? port : DEFAULT_PORT;
}

/**
 * Resolves the portal bind host: a non-blank `PORTAL_HOST` env wins, else a
 * non-blank config host, else the loopback default. Blank or whitespace-only
 * values from either source are ignored so an empty string can never reach
 * `app.listen()` and break startup (which `??` would otherwise accept).
 * @param envHost - Raw `PORTAL_HOST` value, possibly unset or blank.
 * @param configHost - Host from the portal config block, possibly blank.
 * @returns The resolved, non-blank bind host.
 */
function resolveHost(envHost?: string, configHost?: string): string {
  const envTrimmed = envHost?.trim() ?? '';
  if (envTrimmed !== '') return envTrimmed;
  const configTrimmed = configHost?.trim() ?? '';
  return configTrimmed === '' ? DEFAULT_HOST : configTrimmed;
}

/**
 * Resolves the portal listen port: a non-blank `PORTAL_PORT` env wins, else the
 * config port, each normalized to a valid positive integer (else the default).
 * A blank or whitespace-only env value is ignored so it can never mask a
 * configured port by collapsing straight to the default.
 * @param envPort - Raw `PORTAL_PORT` value, possibly unset or blank.
 * @param configPort - Port from the portal config block, if any.
 * @returns A valid listen port.
 */
function resolvePort(envPort?: string, configPort?: number): number {
  const trimmed = envPort?.trim() ?? '';
  return trimmed === '' ? normalizePort(configPort) : normalizePort(trimmed);
}

/**
 * Whether a session secret is too weak to safely sign portal cookies.
 *
 * The portal refuses to boot on a weak/missing secret because session cookies
 * are HMAC-signed with it; a guessable key allows trivial session forgery.
 * @param secret - The resolved session secret.
 * @returns True when the secret is empty, too short, or a known placeholder.
 */
export function isSessionSecretWeak(secret: string): boolean {
  const normalized = secret.trim();
  return normalized.length < MIN_SECRET_LENGTH || KNOWN_WEAK_SECRETS.has(normalized);
}

/**
 * Compares two strings by UTF-16 code point — a locale-independent, stable order
 * (unlike localeCompare, whose collation shifts with the runtime locale/ICU). The
 * credential fingerprint sorts the allow-list with this so an identical config
 * hashes identically across hosts, while still giving `Array.prototype.sort` a
 * deterministic comparator.
 * @param a - First string to compare.
 * @param b - Second string to compare.
 * @returns -1 when a<b, 1 when a>b, and 0 when equal (by code point).
 */
function byCodePoint(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

/**
 * Fingerprints the credentials that authenticate portal sessions — the password
 * hash and the sorted Google allow-list — keyed by the session secret. It is
 * embedded in each issued session and re-checked on every request, so rotating
 * the password (a new hash, even for the same password) or changing the
 * allow-list changes the fingerprint and evicts every prior session. Email order
 * is normalized by code point (locale-independent) so a mere reordering does not
 * needlessly log everyone out, and an identical config fingerprints identically
 * across hosts.
 * @param rt - Resolved portal runtime carrying the live credentials + secret.
 * @returns A hex fingerprint of the current portal credentials.
 */
export function credentialFingerprint(rt: IPortalRuntime): string {
  const emails = [...(rt.portal.google?.allowedEmails ?? [])].sort(byCodePoint).join(',');
  const material = `${rt.portal.passwordHash ?? ''}\n${emails}`;
  return createHmac('sha256', rt.sessionSecret).update(`fp:${material}`).digest('hex');
}

/**
 * Resolves whether portal cookies should carry the `Secure` attribute. Enable
 * for HTTPS deployments (e.g. behind a TLS reverse proxy); keep it off for
 * plain-HTTP localhost/LAN so browsers still send the cookie. `PORTAL_SECURE_COOKIES`
 * env wins over the config flag.
 * @param portal - Portal config block.
 * @returns True when cookies must be marked Secure.
 */
export function resolveSecureCookies(portal: IPortalConfig): boolean {
  const override = process.env.PORTAL_SECURE_COOKIES;
  if (override === 'true') return true;
  if (override === 'false') return false;
  return portal.secureCookies === true;
}

/**
 * Checks a CIDR suffix against the address family it qualifies.
 * @param prefix - The text following the `/`.
 * @param family - Address family reported by `isIP`, either 4 or 6.
 * @returns True when the suffix is an in-range prefix length.
 */
function isPrefixLength(prefix: string, family: number): boolean {
  if (!/^\d+$/.test(prefix)) return false;
  const max = family === IPV6_FAMILY ? IPV6_BITS : IPV4_BITS;
  return Number(prefix) <= max;
}

/**
 * Decides whether one `PORTAL_TRUST_PROXY` entry names something Fastify can
 * match a connecting socket against.
 * @param entry - A single trimmed entry, such as `127.0.0.1`, `10.0.0.0/8`, or `loopback`.
 * @returns True when Fastify can compile the entry into an address test.
 */
function isProxyAddress(entry: string): boolean {
  if (PROXY_SUBNET_NAMES.has(entry)) return true;
  const parts = entry.split('/');
  if (parts.length > 2) return false;
  const family = isIP(parts[0]);
  if (family === 0) return false;
  if (parts.length === 1) return true;
  return isPrefixLength(parts[1], family);
}

/**
 * Splits a raw `PORTAL_TRUST_PROXY` value into its individual entries.
 *
 * Empty members are dropped, so a trailing comma or an unset interpolated
 * variable is tolerated rather than being treated as a malformed value. Doing
 * so cannot widen trust — the result is always a subset of what was written —
 * and it keeps a harmless typo from collapsing the portal into the silent
 * single-bucket mode. An entry that names something invalid is a different
 * matter and rejects the whole value; see {@link resolveTrustProxy}.
 * @param raw - Raw environment value, comma-separated.
 * @returns Trimmed, non-empty entries in declaration order.
 */
function proxyEntries(raw: string): string[] {
  const parts = raw.split(',');
  const trimmed = parts.map((part) => part.trim());
  return trimmed.filter((part) => part.length > 0);
}

/**
 * Resolves which proxies may speak for their callers via `X-Forwarded-*`, from
 * `PORTAL_TRUST_PROXY`.
 *
 * This decides which address the rate limiter and the logs attribute a request
 * to. Trusting the header when nothing rewrites it lets any caller forge its
 * own client address and slip the per-IP limits, so the default is to trust
 * nothing and anything unparseable falls back to that default.
 *
 * Entries name the *proxy's own* address — `loopback` behind `tailscale serve`,
 * or an IP/CIDR such as `10.0.0.0/8` — so a forwarded header is honoured only
 * on connections that genuinely arrive from that proxy.
 *
 * A bare hop count is refused. Fastify removed it in 5.12.1 because it matched
 * every connection regardless of origin, which left anyone able to reach the
 * portal directly free to forge their own address (GHSA-3m5p-2c4r-xxw2). `true`
 * is refused for the same reason: it hands the rate-limit key to whoever sent
 * the request.
 * @returns `false` to trust no forwarded header, or the proxy addresses to trust.
 */
export function resolveTrustProxy(): PortalTrustProxy {
  const raw = process.env.PORTAL_TRUST_PROXY?.trim() ?? '';
  const entries = proxyEntries(raw);
  if (entries.length === 0) return false;
  return entries.every(isProxyAddress) ? entries : false;
}

/**
 * Reports whether `PORTAL_TRUST_PROXY` still carries a bare proxy hop count.
 *
 * Fastify 5.12.1 removed that form, so such a value now resolves to "trust
 * nothing", which quietly collapses every caller into a single rate-limit
 * bucket. Callers use this to warn the operator to name the proxy's address
 * instead of counting hops.
 *
 * A sign is tolerated so a stray `+1` is still recognised as the old form and
 * earns the specific upgrade advice rather than the generic rejection notice.
 * @returns True when the configured value is a bare integer.
 */
export function isLegacyProxyHopCount(): boolean {
  const raw = process.env.PORTAL_TRUST_PROXY?.trim() ?? '';
  return /^[+-]?\d+$/.test(raw);
}

/**
 * Reports whether `PORTAL_TRUST_PROXY` was set to something the parser refused.
 *
 * Rejection is deliberately indistinguishable from "unset" at runtime, both
 * being "trust nothing". That is safe but silent: the operator believes the
 * portal reads `X-Forwarded-For` while every caller in fact shares one
 * rate-limit bucket. Callers use this to say so out loud at boot.
 *
 * The verdict is re-derived from the environment rather than taken from a
 * resolved runtime, so it cannot disagree with itself.
 * @returns True when a value was supplied but none of it could be honoured.
 */
export function isRejectedProxyConfig(): boolean {
  const raw = process.env.PORTAL_TRUST_PROXY?.trim() ?? '';
  return raw !== '' && resolveTrustProxy() === false;
}

/**
 * Whether the resolved bind host exposes the portal beyond loopback.
 *
 * A non-loopback bind (e.g. `0.0.0.0` or a LAN address) makes the portal
 * reachable from the network, so session cookies and freshly typed secrets
 * traverse the wire unless a TLS reverse proxy fronts it. Callers use this to
 * emit a boot warning recommending HTTPS + `PORTAL_SECURE_COOKIES`.
 * @param host - Resolved listen host.
 * @returns True when the host is not a loopback address.
 */
export function isNonLoopbackHost(host: string): boolean {
  return !LOOPBACK_HOSTS.has(host);
}

/**
 * Coerces a raw auth mode to a known {@link PortalAuthMode}, defaulting unknown
 * or missing values to `password` so a hand-edited typo can never reach the
 * factor check with no policy (which would otherwise fail the login request).
 * @param mode - Raw authMode from config (possibly invalid or undefined).
 * @returns A valid portal auth mode.
 */
function normalizeAuthMode(mode?: string): PortalAuthMode {
  return PORTAL_AUTH_MODES.includes(mode as PortalAuthMode) ? (mode as PortalAuthMode) : 'password';
}

/**
 * Resolves host/port/auth/secret from config + env, applying safe defaults.
 * @param config - Merged importer config.
 * @returns Resolved runtime settings for the portal server.
 */
export function resolvePortalRuntime(config: IImporterConfig): IPortalRuntime {
  const portal = config.portal ?? { enabled: false };
  const app = resolvePortalApp(portal);
  return {
    host: resolveHost(process.env.PORTAL_HOST, portal.host),
    port: resolvePort(process.env.PORTAL_PORT, portal.port),
    authMode: normalizeAuthMode(portal.authMode),
    sessionSecret: portal.sessionSecret ?? '',
    secureCookies: resolveSecureCookies(portal),
    trustProxy: resolveTrustProxy(),
    app,
    portal,
  };
}

/**
 * Derives a live per-request runtime from the current config while pinning the
 * settings a running server cannot change: host/port (the socket is already
 * bound) and the session secret (rotating it would invalidate live cookies).
 * Auth mode + credentials (passwordHash, Google client) are read live so a
 * mode/credential change saved via the UI applies on the next request without a
 * process restart.
 * @param boot - The runtime resolved at boot (source of pinned host/port/secret).
 * @param config - The current merged config from the config store.
 * @returns A runtime whose authMode + portal reflect the live config.
 */
export function resolveLiveRuntime(boot: IPortalRuntime, config: IImporterConfig): IPortalRuntime {
  const live = resolvePortalRuntime(config);
  return {
    host: boot.host,
    port: boot.port,
    authMode: live.authMode,
    sessionSecret: boot.sessionSecret,
    secureCookies: boot.secureCookies,
    trustProxy: boot.trustProxy,
    app: live.app,
    portal: live.portal,
  };
}

/**
 * Whether a config string carries a real, non-blank value.
 *
 * Whitespace-only OAuth fields satisfy a plain truthiness check yet can never
 * authenticate anyone, so they must be treated as missing.
 * @param value - Candidate string from config (possibly undefined or blank).
 * @returns True when the value is a non-empty, non-whitespace string.
 */
function hasText(value?: string): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Whether a Google OAuth config has every field needed to run the consent flow
 * AND admit at least one user. Blank/whitespace-only fields count as missing,
 * and without a non-blank allowedEmails entry the consent flow completes but
 * every login is rejected, so the portal would boot un-loginable in google/both
 * mode.
 * @param google - Portal Google config, if present.
 * @returns True when clientId, clientSecret, redirectUri, and at least one
 *          allowedEmails entry are all present and non-blank.
 */
export function isGoogleConfigComplete(
  google?: IPortalGoogleConfig,
): google is IPortalGoogleConfig {
  if (!google) return false;
  return hasText(google.clientId)
    && hasText(google.clientSecret)
    && hasText(google.redirectUri)
    && Boolean(google.allowedEmails?.some(hasText));
}

/**
 * Validates that the resolved auth mode has the credential(s) it needs to log
 * in, so the portal never boots into an un-loginable state — e.g. `password`/
 * `both` with no passwordHash (or a plaintext/malformed one that could never
 * match), or `google`/`both` with an incomplete Google client. This closes the
 * silent lockout users hit as "both doesn't work".
 * @param rt - Resolved portal runtime.
 * @returns An actionable error message, or '' when the auth config is bootable.
 */
export function portalAuthConfigError(rt: IPortalRuntime): string {
  const mode = rt.authMode;
  if ((mode === 'password' || mode === 'both') && !isEncodedHash(rt.portal.passwordHash ?? '')) {
    return 'set portal.passwordHash to an encoded scrypt hash for password/both mode (type a password in the portal, then restart)';
  }
  if ((mode === 'google' || mode === 'both') && !isGoogleConfigComplete(rt.portal.google)) {
    return 'set portal.google.clientId, clientSecret, redirectUri, and at least one allowedEmails entry for google/both mode';
  }
  return '';
}

/**
 * Single reason the portal must refuse to boot, or '' when it is safe to start:
 * a weak session secret (cookie-forgery risk) or an un-loginable auth config.
 * @param rt - Resolved portal runtime.
 * @returns A boot-blocking reason, or '' when the portal may start.
 */
export function portalBootBlocker(rt: IPortalRuntime): string {
  if (isSessionSecretWeak(rt.sessionSecret)) {
    return 'set a strong portal.sessionSecret (>=16 chars) in credentials.json';
  }
  return portalAuthConfigError(rt);
}
