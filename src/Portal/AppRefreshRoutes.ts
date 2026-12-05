/**
 * The app's refresh and revoke endpoints.
 *
 * A refresh token is single-use: presenting one always replaces it. That makes
 * a second presentation of the same token evidence that a copy exists, and the
 * whole family it belongs to is destroyed rather than guessing which holder
 * was the real app. A presentation shortly after the rotation, before its
 * successor was ever used, is taken for a lost reply instead (see
 * `ROTATION_OVERLAP_MS` in `AppTokenStore`).
 *
 * Revocation answers the same way whether or not the token existed, so the
 * endpoint cannot be used to test tokens.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { fail, isFail, type Procedure, succeed } from '../Types/Index.js';
import {
  APP_UNCONFIGURED,
  type IGrantedTokens,
  INVALID_GRANT,
  INVALID_REQUEST,
  isField,
  MINUTE_MS,
  reserveIssueTime,
  tokenResponse,
} from './AppTokenRoutes.js';
import type {
  AppTokenOpener, AppTokenStore, IAppTokenRecord, IIssuedToken,
} from './AppTokenStore.js';
import { isAuthorized } from './PortalAuthPolicy.js';
import { LOGIN_MAX, RATE_WINDOW, REFRESH_MAX } from './PortalRateLimit.js';
import { APP_GRANT_SCHEMA, APP_REVOKE_SCHEMA } from './PortalRouteSchemas.js';
import {
  credentialFingerprint,
  type IPortalRuntime,
  type RuntimeAccessor,
} from './PortalRuntime.js';
import { createSession, type ISessionPayload } from './PortalSession.js';

/** Collaborators the refresh endpoints need, injected to avoid an import cycle. */
export interface IAppRefreshDeps {
  live: RuntimeAccessor;
  /** Opens the refresh-token store with the lifetime new tokens get. */
  openTokens: AppTokenOpener;
  /** Durable issue-time source; defaults to the wall clock in unit tests. */
  issueTime?: () => Procedure<number>;
}

/**
 * Reads the refresh token out of an untrusted request body.
 * @param body - The parsed JSON request body.
 * @returns Procedure with the token, or a failure naming `invalid_request`.
 */
export function parseRefreshBody(body: unknown): Procedure<string> {
  const raw = (body ?? {}) as Record<string, unknown>;
  const token = raw.refreshToken;
  if (!isField(token)) return fail(INVALID_REQUEST);
  return succeed(token);
}

/**
 * Rebuilds the session a refresh token stands for, so the live auth mode can
 * be applied to it exactly as it would be to a browser session.
 * @param record - The refresh token record.
 * @param expires - When the access token minted from it will expire.
 * @returns A session payload carrying the record's factors.
 */
function sessionOfRecord(record: IAppTokenRecord, expires: number): ISessionPayload {
  return {
    email: record.email,
    google: record.factors.google,
    password: record.factors.password,
    expires,
    fingerprint: record.fingerprint,
    typ: 'access',
    family: record.familyId,
  };
}

/**
 * Re-checks a rotated record against the live configuration, destroying the
 * family when it no longer earns the access it was originally granted.
 * @param issued - The freshly rotated token pair.
 * @param tokens - The token store opened for this request.
 * @param runtime - Live portal runtime.
 * @returns Procedure with the pair, or a failure naming `invalid_grant`.
 */
function validateRotation(
  issued: IIssuedToken,
  tokens: AppTokenStore,
  runtime: IPortalRuntime,
): Procedure<IIssuedToken> {
  const { record } = issued;
  const session = sessionOfRecord(record, record.expiresAt);
  const isDrifted = record.fingerprint !== credentialFingerprint(runtime);
  const isStillAllowed = isAuthorized(session, runtime.authMode);
  if (!isDrifted && isStillAllowed) return succeed(issued);
  tokens.revokeFamily(record.familyId);
  return fail(INVALID_GRANT);
}

/** What one rotation needs: the token store, runtime and issue-time source. */
export interface IRotateInput {
  readonly tokens: AppTokenStore;
  readonly runtime: IPortalRuntime;
  readonly issueTime?: () => Procedure<number>;
}

/**
 * Rotates a refresh token and mints the access token that goes with it.
 * @param token - The refresh token presented by the app.
 * @param input - The token store, runtime and durable issue-time source.
 * @returns Procedure with the response body, or a failure naming the cause.
 */
export function rotateTokens(
  token: string, input: IRotateInput,
): Procedure<IGrantedTokens> {
  const issuedAt = reserveIssueTime(input.issueTime);
  if (isFail(issuedAt)) return fail('Token issuance failed');
  const rotated = input.tokens.rotate(token);
  if (isFail(rotated)) return fail(INVALID_GRANT);
  const checked = validateRotation(rotated.data, input.tokens, input.runtime);
  if (isFail(checked)) return checked;
  const minutes = input.runtime.app.accessTokenTtlMinutes;
  const ttlMs = minutes * MINUTE_MS;
  const claims = sessionOfRecord(checked.data.record, issuedAt.data + ttlMs);
  const accessToken = createSession(claims, input.runtime.sessionSecret, {
    ttlMs, issuedAt: issuedAt.data,
  });
  const body = tokenResponse(checked.data, accessToken, minutes);
  return succeed(body);
}

/**
 * Handles one refresh exchange.
 * @param req - Incoming request.
 * @param reply - Outgoing reply.
 * @param deps - Injected collaborators.
 * @returns The reply, already sent.
 */
function handleRefresh(
  req: FastifyRequest,
  reply: FastifyReply,
  deps: IAppRefreshDeps,
): FastifyReply {
  const runtime = deps.live();
  if (!runtime.app.enabled) return reply.code(503).send({ error: APP_UNCONFIGURED });
  const parsed = parseRefreshBody(req.body);
  if (isFail(parsed)) return reply.code(400).send({ error: INVALID_REQUEST });
  const tokens = deps.openTokens(runtime.app.refreshTokenTtlDays);
  const granted = rotateTokens(parsed.data, { tokens, runtime, issueTime: deps.issueTime });
  if (isFail(granted)) {
    const status = granted.message === 'Token issuance failed' ? 500 : 400;
    return reply.code(status).send({
      error: status === 500 ? 'Token issuance failed' : INVALID_GRANT,
    });
  }
  return reply.code(200).send(granted.data);
}

/**
 * Handles one revocation, which never reports whether the token was real.
 *
 * Unlike the other app routes this one does not refuse when app sign-in is
 * switched off. Turning the feature off leaves issued tokens alive, so an
 * operator still needs a way to destroy them. A token file that cannot be read
 * throws, so the app is told the sign-out failed instead of `ok`.
 * @param req - Incoming request.
 * @param reply - Outgoing reply.
 * @param deps - Injected collaborators.
 * @returns The reply, already sent.
 * @throws StorageError when the token file cannot be read or saved.
 */
function handleRevoke(
  req: FastifyRequest,
  reply: FastifyReply,
  deps: IAppRefreshDeps,
): FastifyReply {
  const parsed = parseRefreshBody(req.body);
  if (isFail(parsed)) return reply.code(200).send({ ok: true });
  const runtime = deps.live();
  const tokens = deps.openTokens(runtime.app.refreshTokenTtlDays);
  tokens.revokeByToken(parsed.data);
  return reply.code(200).send({ ok: true });
}

/**
 * Registers the app refresh and revoke endpoints.
 * @param app - Fastify instance to register on.
 * @param deps - Injected collaborators.
 * @returns A marker confirming registration ran.
 */
export function registerAppRefreshRoutes(
  app: FastifyInstance,
  deps: IAppRefreshDeps,
): { registered: true } {
  const refresh = {
    config: { rateLimit: { max: REFRESH_MAX, timeWindow: RATE_WINDOW } },
    schema: APP_GRANT_SCHEMA,
  };
  const revoke = {
    config: { rateLimit: { max: LOGIN_MAX, timeWindow: RATE_WINDOW } },
    schema: APP_REVOKE_SCHEMA,
  };
  app.post('/auth/app/refresh', refresh, (req, reply) => handleRefresh(req, reply, deps));
  app.post('/auth/app/revoke', revoke, (req, reply) => handleRevoke(req, reply, deps));
  return { registered: true };
}
