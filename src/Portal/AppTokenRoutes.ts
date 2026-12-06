/**
 * The app's token endpoint: it trades a one-time authorization code for a
 * short-lived access token and a rotating refresh token.
 *
 * Every check here is a re-check. The authorize endpoint already decided the
 * caller was allowed in, but that decision was made in a browser, minutes ago,
 * against credentials that may since have changed - so the code is only
 * honoured while it still matches the live configuration.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { getLogger } from '../Logger/Index.js';
import { fail, isFail, isSuccess, type Procedure,succeed } from '../Types/Index.js';
import type { AppAuthCodes, IAuthCodeRecord } from './AppAuthCodes.js';
import type { AppTokenOpener, AppTokenStore, IIssuedToken } from './AppTokenStore.js';
import { verifyChallenge } from './Pkce.js';
import { isAuthorized } from './PortalAuthPolicy.js';
import { LOGIN_MAX, RATE_WINDOW } from './PortalRateLimit.js';
import { APP_GRANT_SCHEMA } from './PortalRouteSchemas.js';
import {
  credentialFingerprint,
  type IPortalRuntime,
  type RuntimeAccessor,
} from './PortalRuntime.js';
import { createSession, type ISessionPayload, SESSION_NOT_ISSUED } from './PortalSession.js';
import type SessionState from './SessionState.js';

/** Longest value accepted in any request field, well above every real one. */
const MAX_FIELD = 512;
/** Error body for a malformed request. */
export const INVALID_REQUEST = 'invalid_request';
/** Error body for anything the caller is not entitled to. */
export const INVALID_GRANT = 'invalid_grant';
/** Body returned whenever app sign-in is switched off. */
export const APP_UNCONFIGURED = 'App sign-in is not configured';
/** One minute, in milliseconds. */
export const MINUTE_MS = 60_000;
/** Seconds in a minute, for the `expiresIn` field. */
export const SECONDS_PER_MINUTE = 60;

/** Collaborators the token endpoint needs, injected to avoid an import cycle. */
export interface IAppTokenDeps {
  live: RuntimeAccessor;
  codes: AppAuthCodes;
  /** Opens the refresh-token store with the lifetime new tokens get. */
  openTokens: AppTokenOpener;
  /** Durable session state every minted access token reserves its issue time from. */
  state: SessionState;
}

/** What one exchange works with: the code table, the store opened for it and session state. */
interface IExchange {
  codes: AppAuthCodes;
  tokens: AppTokenStore;
  state: SessionState;
}

/** A spent code together with the issue time reserved for its access token. */
interface IRedeemed {
  record: IAuthCodeRecord;
  issuedAt: number;
}

/** The validated shape of a token request body. */
export interface ITokenRequest {
  code: string;
  verifier: string;
  redirectUri: string;
}

/** What a successful exchange hands back to the app. */
export interface IGrantedTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  tokenType: 'Bearer';
  sessionId: string;
}

/**
 * Whether an untrusted body field is a string of a plausible length.
 * @param value - The raw field taken off the request body.
 * @returns True when the field can be used as-is.
 */
export function isField(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_FIELD;
}

/**
 * Validates the token request body without revealing which field was wrong.
 * @param body - The parsed JSON request body.
 * @returns Procedure with the request, or a failure naming `invalid_request`.
 */
export function parseTokenBody(body: unknown): Procedure<ITokenRequest> {
  const raw = (body ?? {}) as Record<string, unknown>;
  const code = raw.code;
  const verifier = raw.code_verifier;
  const redirectUri = raw.redirect_uri;
  const isUsable = isField(code) && isField(verifier) && isField(redirectUri);
  if (!isUsable) return fail(INVALID_REQUEST);
  return succeed({ code, verifier, redirectUri });
}

/**
 * Rebuilds the session the code stands for, so the live auth mode can be
 * applied to it exactly as it would be to a browser session.
 * @param record - The redeemed authorization code.
 * @returns A session payload carrying the code's factors.
 */
function sessionOfCode(record: IAuthCodeRecord): ISessionPayload {
  return {
    email: record.email,
    google: record.factors.google,
    password: record.factors.password,
    expires: record.expiresAt,
    fingerprint: record.fingerprint,
    typ: 'access',
  };
}

/**
 * Re-checks a redeemed code against the request and the live configuration.
 * @param record - The redeemed authorization code.
 * @param request - The validated token request.
 * @param runtime - Live portal runtime.
 * @returns Procedure with the record, or a failure naming `invalid_grant`.
 */
function validateGrant(
  record: IAuthCodeRecord,
  request: ITokenRequest,
  runtime: IPortalRuntime,
): Procedure<IAuthCodeRecord> {
  if (record.redirectUri !== request.redirectUri) return fail(INVALID_GRANT);
  const isProven = verifyChallenge(request.verifier, record.challenge);
  if (!isProven) return fail(INVALID_GRANT);
  const live = credentialFingerprint(runtime);
  if (record.fingerprint !== live) return fail(INVALID_GRANT);
  const session = sessionOfCode(record);
  const isStillAllowed = isAuthorized(session, runtime.authMode);
  if (!isStillAllowed) return fail(INVALID_GRANT);
  return succeed(record);
}

/**
 * Revokes everything the first redemption of a replayed code handed out.
 *
 * A replay means the code reached someone it should not have, so the tokens it
 * bought are destroyed. That silently ends a device's access, which is worth a
 * line in the log; the code, the verifier and the tokens are not.
 * @param exchange - The code table and token store of this exchange.
 * @param code - The code that was presented twice.
 * @returns How many refresh tokens were revoked.
 */
function revokeReplayedFamily(exchange: IExchange, code: string): number {
  const family = exchange.codes.familyOf(code);
  if (!isSuccess(family)) return 0;
  const revoked = exchange.tokens.revokeFamily(family.data);
  getLogger().warn(`Portal: app authorization code replayed; revoked ${String(revoked)} token(s)`);
  return revoked;
}

/**
 * Reserves the access token's issue time, then spends the code. Reserving
 * first means a session-state outage leaves the code redeemable for a retry.
 * @param exchange - The code table, token store and session state of this exchange.
 * @param code - The validated code to spend.
 * @returns Procedure with the spent code and its issue time, or a failure
 *   naming `SESSION_NOT_ISSUED` or `invalid_grant`.
 */
function spendCode(exchange: IExchange, code: string): Procedure<IRedeemed> {
  const issuedAt = exchange.state.issueTime();
  if (isFail(issuedAt)) return fail(SESSION_NOT_ISSUED);
  const consumed = exchange.codes.consume(code);
  if (isFail(consumed)) {
    if (consumed.status === 'reused') revokeReplayedFamily(exchange, code);
    return fail(INVALID_GRANT);
  }
  return succeed({ record: consumed.data, issuedAt: issuedAt.data });
}

/**
 * Redeems the code and re-validates it, treating a replay as a breach.
 * @param exchange - The code table, token store and session state of this exchange.
 * @param request - The validated token request.
 * @param runtime - Live portal runtime.
 * @returns Procedure with the spent code and its issue time, or a failure
 *   naming `SESSION_NOT_ISSUED` or `invalid_grant`.
 */
function redeemCode(
  exchange: IExchange,
  request: ITokenRequest,
  runtime: IPortalRuntime,
): Procedure<IRedeemed> {
  const peeked = exchange.codes.peek(request.code);
  if (isFail(peeked)) {
    if (peeked.status === 'reused') revokeReplayedFamily(exchange, request.code);
    return fail(INVALID_GRANT);
  }
  const validated = validateGrant(peeked.data, request, runtime);
  if (isFail(validated)) return fail(INVALID_GRANT);
  return spendCode(exchange, request.code);
}

/**
 * Answers a refused grant: 503 when no issue time could be reserved, so the
 * app retries later, and `invalid_grant` for everything else.
 * @param reply - Outgoing reply.
 * @param reason - The refusal's failure message.
 * @returns The reply, already sent.
 */
export function refuseGrant(reply: FastifyReply, reason: string): FastifyReply {
  if (reason === SESSION_NOT_ISSUED) return reply.code(503).send({ error: SESSION_NOT_ISSUED });
  return reply.code(400).send({ error: INVALID_GRANT });
}

/**
 * Shapes the response body around a freshly issued token pair.
 * @param issued - The refresh token record and its one-time clear value.
 * @param accessToken - The signed access token.
 * @param minutes - Access token lifetime in minutes.
 * @returns The response body handed to the app.
 */
export function tokenResponse(
  issued: IIssuedToken,
  accessToken: string,
  minutes: number,
): IGrantedTokens {
  return {
    accessToken,
    refreshToken: issued.token,
    expiresIn: minutes * SECONDS_PER_MINUTE,
    tokenType: 'Bearer',
    sessionId: issued.record.id,
  };
}

/**
 * Issues the token pair for a spent code.
 * @param redeemed - The spent code and the issue time reserved for it.
 * @param exchange - The code table and token store of this exchange.
 * @param runtime - Live portal runtime.
 * @returns The response body handed to the app.
 */
function issueTokens(
  redeemed: IRedeemed,
  exchange: IExchange,
  runtime: IPortalRuntime,
): IGrantedTokens {
  const { record, issuedAt } = redeemed;
  const minutes = runtime.app.accessTokenTtlMinutes;
  const grant = {
    deviceName: record.deviceName,
    email: record.email,
    factors: record.factors,
    fingerprint: record.fingerprint,
  };
  const issued = exchange.tokens.issue(grant);
  exchange.codes.bindFamily(record.code, issued.record.familyId);
  const claims = { ...sessionOfCode(record), family: issued.record.familyId };
  const ttlMs = minutes * MINUTE_MS;
  const accessToken = createSession(claims, runtime.sessionSecret, { ttlMs, issuedAt });
  return tokenResponse(issued, accessToken, minutes);
}

/**
 * Handles one token exchange.
 * @param req - Incoming request.
 * @param reply - Outgoing reply.
 * @param deps - Injected collaborators.
 * @returns The reply, already sent.
 */
function handleToken(
  req: FastifyRequest,
  reply: FastifyReply,
  deps: IAppTokenDeps,
): FastifyReply {
  const runtime = deps.live();
  if (!runtime.app.enabled) return reply.code(503).send({ error: APP_UNCONFIGURED });
  const parsed = parseTokenBody(req.body);
  if (isFail(parsed)) return reply.code(400).send({ error: INVALID_REQUEST });
  const tokens = deps.openTokens(runtime.app.refreshTokenTtlDays);
  const exchange: IExchange = { codes: deps.codes, tokens, state: deps.state };
  const granted = redeemCode(exchange, parsed.data, runtime);
  if (isFail(granted)) return refuseGrant(reply, granted.message);
  const body = issueTokens(granted.data, exchange, runtime);
  return reply.code(200).send(body);
}

/**
 * Registers the app token endpoint.
 * @param app - Fastify instance to register on.
 * @param deps - Injected collaborators.
 * @returns A marker object so callers can assert registration happened.
 */
export function registerAppTokenRoutes(
  app: FastifyInstance,
  deps: IAppTokenDeps,
): { registered: true } {
  const options = {
    config: { rateLimit: { max: LOGIN_MAX, timeWindow: RATE_WINDOW } },
    schema: APP_GRANT_SCHEMA,
  };
  app.post('/auth/app/token', options, (req, reply) => handleToken(req, reply, deps));
  return { registered: true };
}
