/**
 * Stateless signed-cookie session for the portal. A session is an HMAC-signed
 * JSON token (`base64(payload).sig`) carrying which factors are satisfied, an
 * expiry, a credential fingerprint, and the transport it was minted for. No
 * server store needed; the signing key is the portal secret. The fingerprint
 * binds the session to the credentials in force when it was issued, so the
 * guard can evict it once those change.
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

import type { Procedure } from '../Types/Index.js';
import { fail, isFail, succeed } from '../Types/Index.js';

/** Lifetime of a browser cookie session. */
export const COOKIE_TTL_MS = 12 * 60 * 60 * 1000;

/** Default lifetime of an API access token. */
export const ACCESS_TTL_MS = 15 * 60 * 1000;

/**
 * Reply sent when durable session state cannot reserve an issue time, so no
 * token is minted rather than one the guard could not account for.
 */
export const SESSION_NOT_ISSUED = 'Session could not be issued';

/**
 * Transport a session token is valid for. Cookie sessions and bearer access
 * tokens are signed with the same key, so without this claim either could be
 * replayed as the other.
 */
export type SessionType = 'cookie' | 'access';

/** Auth factors completed by the current session. */
export interface ISessionPayload {
  email?: string;
  google: boolean;
  password: boolean;
  expires: number;
  /** Fingerprint of the credentials in force when the session was issued. */
  fingerprint: string;
  /** Transport this token may be presented on. */
  typ: SessionType;
  /** Refresh-token family an app access token was minted from, when it was. */
  family?: string;
  /** Unique session identifier, added to new tokens. */
  jti?: string;
  /** Issue time, added to new tokens. */
  iat?: number;
}

/**
 * Computes the HMAC-SHA256 signature for a payload string.
 * @param payload - base64 payload to sign.
 * @param secret - Portal session secret.
 * @returns Hex signature.
 */
function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

/** Lifetime and issue time for a new token. */
export interface ISessionOptions {
  /**
   * Lifetime of the token, in milliseconds, counted from the issue time or
   * from now when the issue time is ahead of the clock.
   */
  readonly ttlMs: number;
  /** Issue time to stamp; must not predate the durable epoch. */
  readonly issuedAt?: number;
}

/**
 * Encodes a session payload into a signed token. An issue time reserved ahead
 * of the clock (after the clock is set back) never lengthens the token.
 * @param data - Factors, email, fingerprint, and transport to embed (expiry is added automatically).
 * @param secret - Portal session secret.
 * @param options - Token lifetime, or the lifetime plus an explicit issue time.
 * @returns Signed `payload.sig` token string.
 */
export function createSession(
  data: Omit<ISessionPayload, 'expires' | 'jti' | 'iat'>,
  secret: string,
  options: number | ISessionOptions,
): string {
  const now = Date.now();
  const { ttlMs, issuedAt = now } = typeof options === 'number'
    ? { ttlMs: options }
    : options;
  const expires = Math.min(issuedAt, now) + ttlMs;
  const payload = { ...data, jti: randomUUID(), iat: issuedAt, expires };
  const json = JSON.stringify(payload);
  const body = Buffer.from(json).toString('base64url');
  const signature = sign(body, secret);
  return `${body}.${signature}`;
}

/**
 * Narrows an untrusted value to a known session transport.
 * @param value - Candidate `typ` claim from a parsed token body.
 * @returns True when the value is one of the known transports.
 */
function isSessionType(value: unknown): value is SessionType {
  return value === 'cookie' || value === 'access';
}

/**
 * Narrows an untrusted value to a string that may be absent.
 * @param value - Candidate claim from a parsed token body.
 * @returns True when the value is a string or was never set.
 */
function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

/**
 * Narrows the required session claims.
 * @param payload - Parsed token body.
 * @returns True when the core claims have the expected types.
 */
function hasCoreClaims(payload: Record<string, unknown>): boolean {
  return typeof payload.expires === 'number'
    && typeof payload.google === 'boolean'
    && typeof payload.password === 'boolean'
    && typeof payload.fingerprint === 'string'
    && isSessionType(payload.typ);
}

/**
 * Narrow the optional session claims added by newer releases.
 * @param payload - Parsed token body.
 * @returns True when every present optional claim has the expected type.
 */
function hasOptionalClaims(payload: Record<string, unknown>): boolean {
  return isOptionalString(payload.family)
    && isOptionalString(payload.jti)
    && (payload.iat === undefined || typeof payload.iat === 'number')
    && isOptionalString(payload.email);
}

/**
 * Narrows untrusted parsed JSON to a well-formed session payload.
 *
 * The cookie body is attacker-controllable, so a tampered or truncated payload
 * that still carries a valid signature must be rejected before the `/api/*`
 * guard trusts it as a logged-in session.
 * @param value - Parsed JSON of unknown shape from the cookie body.
 * @returns True when the value carries boolean factor flags, a numeric expiry, a known transport, and a string/absent email.
 */
function isSessionPayload(value: unknown): value is ISessionPayload {
  if (typeof value !== 'object' || value === null) return false;
  const payload = value as Record<string, unknown>;
  return hasCoreClaims(payload) && hasOptionalClaims(payload);
}

/**
 * Verifies a session token's signature and claims whatever its expiry. Only
 * for ending a session, so a server clock running ahead cannot skip it; any
 * path that grants access must use {@link readSession}.
 * @param token - The `payload.sig` cookie value.
 * @param secret - Portal session secret.
 * @returns Procedure with the payload, or failure when invalid/tampered.
 */
export function readSessionIgnoringExpiry(
  token: string, secret: string,
): Procedure<ISessionPayload> {
  const [body, sig] = token.split('.');
  if (!body || !sig) return fail('Malformed session token');
  const expected = sign(body, secret);
  const want = Buffer.from(expected);
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return fail('Bad signature');
  try {
    const decoded = Buffer.from(body, 'base64url').toString();
    const parsed = JSON.parse(decoded) as unknown;
    return isSessionPayload(parsed) ? succeed(parsed) : fail('Malformed session payload');
  } catch {
    // Untrusted cookie: a bad base64/JSON body yields "no session", never a throw.
    return fail('Malformed session payload');
  }
}

/**
 * Verifies a session token and returns its payload when valid + unexpired.
 * @param token - The `payload.sig` cookie value.
 * @param secret - Portal session secret.
 * @returns Procedure with the payload, or failure when invalid/tampered/expired.
 */
export function readSession(token: string, secret: string): Procedure<ISessionPayload> {
  const session = readSessionIgnoringExpiry(token, secret);
  if (isFail(session)) return session;
  return session.data.expires > Date.now() ? session : fail('Session expired');
}
