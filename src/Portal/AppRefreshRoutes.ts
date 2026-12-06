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

import { getLogger } from '../Logger/Index.js';
import {
  fail, type IProcedureFailure, isFail, isSuccess, type Procedure, succeed,
} from '../Types/Index.js';
import {
  APP_UNCONFIGURED,
  type IGrantedTokens,
  INVALID_GRANT,
  INVALID_REQUEST,
  isField,
  MINUTE_MS,
  refuseGrant,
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
import { createSession, type ISessionPayload, SESSION_NOT_ISSUED } from './PortalSession.js';
import type SessionState from './SessionState.js';

/** Failure status of a record whose credentials or factors no longer earn access. */
const DRIFTED = 'drifted';

/** Collaborators the refresh endpoints need, injected to avoid an import cycle. */
export interface IAppRefreshDeps {
  live: RuntimeAccessor;
  /** Opens the refresh-token store with the lifetime new tokens get. */
  openTokens: AppTokenOpener;
  /** Durable session state every minted access token reserves its issue time from. */
  state: SessionState;
}

/** What one rotation works with. */
export interface IRotationDeps {
  /** The token store opened for this request. */
  tokens: AppTokenStore;
  /** Live portal runtime. */
  runtime: IPortalRuntime;
  /** Durable session state the access token's issue time is reserved from. */
  state: SessionState;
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
 * Reserves the issue time of the access token a rotation will mint.
 * @param state - Durable session state.
 * @returns Procedure with the issue time, or a failure naming `SESSION_NOT_ISSUED`.
 */
function reserveIssueTime(state: SessionState): Procedure<number> {
  const reserved = state.issueTime();
  if (isSuccess(reserved)) return reserved;
  getLogger().warn('App refresh deferred: no session issue time could be reserved', {
    event: 'refresh-deferred',
  });
  return fail(SESSION_NOT_ISSUED);
}

/**
 * Decides whether a record may rotate: it must still earn the access it was
 * granted, and only then is an issue time reserved for its access token. It
 * runs inside the rotation's read, so a refusal saves nothing.
 * @param record - The record the app presented, live or within its overlap.
 * @param deps - The token store, runtime and session state of this rotation.
 * @returns Procedure with the issue time, or a failure: `DRIFTED` status when
 *   the record no longer qualifies, `SESSION_NOT_ISSUED` when nothing could be
 *   reserved.
 */
function admitRecord(record: IAppTokenRecord, deps: IRotationDeps): Procedure<number> {
  const session = sessionOfRecord(record, record.expiresAt);
  const isDrifted = record.fingerprint !== credentialFingerprint(deps.runtime);
  const isStillAllowed = isAuthorized(session, deps.runtime.authMode);
  if (isDrifted || !isStillAllowed) return fail(INVALID_GRANT, { status: DRIFTED });
  return reserveIssueTime(deps.state);
}

/**
 * Turns a refused rotation into the answer the app gets, destroying the family
 * of a record that no longer qualifies.
 * @param refused - Why the rotation was refused.
 * @param presented - The refresh token and the instant its rotation ran at.
 * @param presented.token - The refresh token presented by the app.
 * @param presented.now - The instant the refused rotation ran at.
 * @param tokens - The token store opened for this request.
 * @returns `SESSION_NOT_ISSUED` unchanged, and `invalid_grant` for anything else.
 */
function refuseRotation(
  refused: IProcedureFailure,
  presented: { readonly token: string; readonly now: number },
  tokens: AppTokenStore,
): IProcedureFailure {
  if (refused.message === SESSION_NOT_ISSUED) return refused;
  if (refused.status === DRIFTED) tokens.revokeByToken(presented.token, presented.now);
  return fail(INVALID_GRANT);
}

/**
 * Mints the access token for an admitted rotation and shapes the response.
 * @param issued - The rotated token pair.
 * @param runtime - Live portal runtime.
 * @param issuedAt - The issue time reserved for the access token.
 * @returns The response body handed to the app.
 */
function mintPair(
  issued: IIssuedToken, runtime: IPortalRuntime, issuedAt: number,
): IGrantedTokens {
  const minutes = runtime.app.accessTokenTtlMinutes;
  const ttlMs = minutes * MINUTE_MS;
  const claims = sessionOfRecord(issued.record, issuedAt + ttlMs);
  const accessToken = createSession(claims, runtime.sessionSecret, { ttlMs, issuedAt });
  return tokenResponse(issued, accessToken, minutes);
}

/**
 * Rotates a refresh token and mints the access token that goes with it. The
 * issue time is reserved inside the rotation, before it is saved, so a
 * session-state outage leaves the token unrotated for a retry, and a token
 * that is unknown, replayed or no longer qualifies never reserves one.
 * @param token - The refresh token presented by the app.
 * @param deps - The token store, runtime and session state of this rotation.
 * @returns Procedure with the response body, or a failure naming
 *   `SESSION_NOT_ISSUED` or `invalid_grant`.
 */
export function rotateTokens(token: string, deps: IRotationDeps): Procedure<IGrantedTokens> {
  /**
   * Admits the presented record for this rotation.
   * @param record - The record the app presented.
   * @returns Procedure with the reserved issue time, or why it was refused.
   */
  const gate = (record: IAppTokenRecord): Procedure<number> => admitRecord(record, deps);
  const now = Date.now();
  const rotated = deps.tokens.rotateWith(token, { gate, now });
  if (isFail(rotated)) return refuseRotation(rotated, { token, now }, deps.tokens);
  const body = mintPair(rotated.data, deps.runtime, rotated.data.admitted);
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
  const granted = rotateTokens(parsed.data, { tokens, runtime, state: deps.state });
  if (isFail(granted)) return refuseGrant(reply, granted.message);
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
