/**
 * Bearer-token auth for native/API clients. Reuses the portal's stateless
 * signed-session format, but an access token and a cookie session are minted
 * with different `typ` claims, so this module refuses a cookie value replayed
 * in an `Authorization` header. Because the token embeds the credential
 * fingerprint, a password rotation evicts bearer tokens exactly as it evicts
 * cookie sessions.
 */

import type { FastifyRequest } from 'fastify';

import type { Procedure } from '../Types/Index.js';
import { fail, isFail, succeed } from '../Types/Index.js';
import type { IPortalRuntime } from './PortalRuntime.js';
import { credentialFingerprint } from './PortalRuntime.js';
import type { ISessionPayload, SessionType } from './PortalSession.js';
import { readSession } from './PortalSession.js';
import type SessionState from './SessionState.js';

const BEARER = /^Bearer\s+(\S+)$/i;

/** A live check for the refresh-token family an access token names. */
export type FamilyStatus = (family: string) => Procedure<boolean>;

/** Optional liveness checks applied after the signature/fingerprint checks. */
export interface IVerifyOptions {
  /** Durable revocation/epoch state for cookie sessions. */
  readonly state?: SessionState;
  /** Family liveness for access tokens that carry a `family` claim. */
  readonly familyStatus?: FamilyStatus;
}

/** Arguments for one token verification. */
export interface IVerifyTokenArgs extends IVerifyOptions {
  /** Transport the caller presented the token on. */
  readonly expected: SessionType;
}

/**
 * Applies the optional family-liveness check to a verified payload.
 * @param payload - Signature-verified session payload.
 * @param familyStatus - Live-family checker, when the caller has one.
 * @returns Procedure success when the family is live or absent.
 */
function checkFamily(
  payload: ISessionPayload, familyStatus?: FamilyStatus,
): Procedure<{ valid: true }> {
  if (payload.family === undefined) return succeed({ valid: true as const });
  if (!familyStatus) return fail('Session family unavailable');
  const live = familyStatus(payload.family);
  if (isFail(live)) return live;
  return live.data
    ? succeed({ valid: true as const })
    : fail('Session family revoked');
}

/**
 * Verifies a raw signed-session token against the live runtime: valid signature,
 * unexpired, minted for the transport it arrived on, a credential fingerprint
 * that still matches the current password/allow-list, and any supplied durable
 * session/family liveness state.
 * @param raw - The `payload.sig` token string (from a cookie or bearer header).
 * @param rt - Live runtime carrying the session secret + current credentials.
 * @param args - Expected transport plus durable state and family checks.
 * @returns Procedure with the session payload, or failure when invalid/mismatched/stale.
 */
export function verifyToken(
  raw: string, rt: IPortalRuntime, args: IVerifyTokenArgs,
): Procedure<ISessionPayload> {
  const result = readSession(raw, rt.sessionSecret);
  if (isFail(result)) return result;
  if (result.data.typ !== args.expected) return fail('Wrong token type');
  if (result.data.fingerprint !== credentialFingerprint(rt)) return fail('Credentials changed');
  if (args.state) {
    const checked = args.state.check(result.data);
    if (isFail(checked)) return checked;
  }
  const family = checkFamily(result.data, args.familyStatus);
  return isFail(family) ? family : result;
}

/**
 * Reads and verifies a bearer-token session from a request's `Authorization`
 * header. The scheme match is case-insensitive and the token must be a single
 * non-whitespace run, so a missing or malformed header yields a failure rather
 * than a partial value the verifier would then reject.
 * @param req - Incoming request.
 * @param rt - Live runtime carrying the session secret + current credentials.
 * @param options - Durable state and family liveness checks.
 * @returns Procedure with the session payload, or failure when absent/invalid/stale.
 */
export function bearerSessionOf(
  req: FastifyRequest, rt: IPortalRuntime, options: IVerifyOptions = {},
): Procedure<ISessionPayload> {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return fail('No bearer token');
  const trimmed = header.trim();
  const match = BEARER.exec(trimmed);
  if (!match) return fail('No bearer token');
  return verifyToken(match[1], rt, { expected: 'access', ...options });
}
