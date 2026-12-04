/**
 * Builds and starts the Fastify portal server: cookie + static plugins, auth
 * routes, REST API, and a SPA fallback. Binds host/port from the runtime.
 */

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import fstatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';

import ConfigurationError from '../Errors/ConfigurationError.js';
import { getLogger } from '../Logger/Index.js';
import registerApiRoutes from './PortalApiRoutes.js';
import { registerAuthRoutes } from './PortalAuthRoutes.js';
import PortalConfigStore from './PortalConfigStore.js';
import {
  type IPortalRuntime, isLegacyProxyHopCount, isNonLoopbackHost, isRejectedProxyConfig,
} from './PortalRuntime.js';
import openPortalStores, { type IPortalStores, sweepPortalStores } from './PortalStores.js';
import { handlePortalError } from './PortalValidationError.js';
import type SessionEpochStore from './SessionEpochStore.js';
import type SessionRevocationStore from './SessionRevocationStore.js';

/**
 * Resolves the static UI directory (compiled dist or source fallback).
 * @returns Absolute path to the portal public assets.
 */
function publicDir(): string {
  const file = fileURLToPath(import.meta.url);
  const here = dirname(file);
  const local = join(here, 'Public');
  return existsSync(local) ? local : join(here, '..', '..', 'src', 'Portal', 'Public');
}

/**
 * Whether an unmatched request should fall through to the SPA shell.
 *
 * Only GET navigations to non-API, non-auth, extension-less paths are genuine
 * front-end routes. The query string is ignored so a deep link such as
 * `/report?ref=a.b` is still served the shell instead of being mistaken for a
 * static asset. Missing `/api/*` or `/auth/*` endpoints (and absent static
 * assets) must surface as a JSON 404 rather than be masked by index.html, which
 * would hide routing bugs and break the API contract.
 * @param req - The unmatched incoming request.
 * @returns True when index.html should be served for this request.
 */
function isSpaShellRequest(req: FastifyRequest): boolean {
  const [path] = req.url.split('?');
  return req.method === 'GET'
    && path !== '/api'
    && !path.startsWith('/api/')
    && path !== '/auth'
    && !path.startsWith('/auth/')
    && !path.includes('.');
}

/**
 * Keys the rate limiter on the request's client address.
 *
 * Fastify resolves `req.ip` from `X-Forwarded-For` only as far as the runtime's
 * `trustProxy` setting allows, so a portal behind `tailscale serve` limits the
 * real caller while a directly-exposed portal cannot be tricked by a forged
 * header. Declaring it explicitly keeps that decision visible instead of
 * leaving it to the plugin default.
 * @param req - The incoming request being counted.
 * @returns The address the limiter counts this request against.
 */
function limiterKey(req: FastifyRequest): string {
  return req.ip;
}

/**
 * Assembles the Fastify app with plugins, routes, and SPA fallback.
 * @param rt - Resolved portal runtime.
 * @param store - Config store backing the API.
 * @param stores - Runtime stores the routes read and write.
 * @returns Configured Fastify instance.
 */
export async function buildPortal(
  rt: IPortalRuntime, store: PortalConfigStore, stores: IPortalStores = openPortalStores(),
): Promise<FastifyInstance> {
  const now = Date.now();
  requireSessionStores(stores, now);
  const app = Fastify({ logger: false, trustProxy: rt.trustProxy });
  await app.register(rateLimit, {
    max: 100, timeWindow: '1 minute', keyGenerator: limiterKey,
  });
  await app.register(cookie, { secret: rt.sessionSecret });
  await app.register(fstatic, { root: publicDir() });
  app.setErrorHandler(handlePortalError);
  registerAuthRoutes(app, { boot: rt, config: store, stores });
  registerApiRoutes(app, store, stores);
  app.setNotFoundHandler((req, reply) => (
    isSpaShellRequest(req) ? reply.sendFile('index.html') : reply.code(404).send({ error: 'Not found' })
  ));
  return await app;
}

const HOP_COUNT_WARNING = '⚠️  PORTAL_TRUST_PROXY is set to a proxy hop count, a form Fastify removed in '
  + '5.12.1 because it trusted X-Forwarded-For on every connection regardless of who opened it '
  + '(GHSA-3m5p-2c4r-xxw2). The portal is therefore trusting no forwarded header, so every caller '
  + 'now shares one rate-limit bucket. Name the proxy\'s own address instead: `loopback` behind '
  + '`tailscale serve`, or an IP/CIDR such as 10.0.0.0/8.';

const REJECTED_PROXY_WARNING = '⚠️  PORTAL_TRUST_PROXY was set to a value the portal could not parse, '
  + 'so it is trusting no forwarded header and every caller now shares one rate-limit bucket. '
  + 'Each entry must name a proxy address: `loopback`, `linklocal`, `uniquelocal`, an IP, or a '
  + 'CIDR such as 10.0.0.0/8.';

/**
 * Builds the warning shown when the portal listens beyond loopback.
 * @param host - Resolved bind host.
 * @returns The warning line to log.
 */
function exposedHostWarning(host: string): string {
  return `⚠️  Portal is bound to non-loopback host ${host} and reachable from the network. `
    + 'Put it behind a TLS reverse proxy and set PORTAL_SECURE_COOKIES=true so cookies '
    + 'and secrets are never sent over plain HTTP. Set PORTAL_TRUST_PROXY to the proxy\'s own '
    + 'address (`loopback` when it shares the host), or the rate limits will count the proxy '
    + 'instead of the caller and one client can spend the login budget for everyone.';
}

/**
 * Reports how `PORTAL_TRUST_PROXY` was interpreted, when that deserves saying.
 *
 * A hop count earns the specific upgrade advice; anything else unparseable
 * earns the generic notice. Both resolve to "trust nothing", which is safe but
 * indistinguishable from an unset value unless the operator is told.
 * @returns Warning lines, empty when the setting was honoured or absent.
 */
function proxyWarnings(): string[] {
  if (isLegacyProxyHopCount()) return [HOP_COUNT_WARNING];
  const isRejected = isRejectedProxyConfig();
  return isRejected ? [REJECTED_PROXY_WARNING] : [];
}

/**
 * Collects the boot warnings the resolved runtime deserves.
 * @param rt - Resolved portal runtime.
 * @returns Warning lines to log, empty when nothing is amiss.
 */
function bootWarnings(rt: IPortalRuntime): string[] {
  const warnings = proxyWarnings();
  if (!isNonLoopbackHost(rt.host)) return warnings;
  const exposed = exposedHostWarning(rt.host);
  warnings.push(exposed);
  return warnings;
}

/**
 * Requires both session stores to initialize, throwing otherwise.
 * @param stores - The portal's runtime stores.
 * @param now - Current epoch milliseconds.
 * @returns Confirmation that the stores are ready.
 */
function requireSessionStores(stores: IPortalStores, now: number): { ready: true } {
  const state = initializeSessionStores(stores, now);
  if (!state.isReady) throw new ConfigurationError(`Portal cannot start: ${state.reason}`);
  return { ready: true as const };
}

/**
 * Logs a session-store failure and returns the startup failure.
 * @param message - Operator-facing detail.
 * @returns The failed initialization result.
 */
function sessionStoreFailure(message: string): { isReady: false; reason: string } {
  getLogger().warn(message);
  return { isReady: false, reason: message };
}

/**
 * Initializes the durable session stores used by the auth guard and logout.
 * @param stores - The portal's runtime stores.
 * @param now - Current epoch milliseconds.
 * @returns Whether both stores are usable, with a reason when not.
 */
function initializeSessionStores(
  stores: IPortalStores, now: number,
): { isReady: boolean; reason: string } {
  const epochStore = stores.sessionEpoch();
  const epochExists = epochStore.exists();
  if (!epochExists.success) return sessionStoreFailure('Session epoch store is unreadable');
  const revocations = stores.sessionRevocations();
  if (!epochExists.data) return initializeFirstStart(revocations, epochStore, now);
  const current = epochStore.current(now);
  if (!current.success) return sessionStoreFailure('Session epoch store is unreadable');
  const revocationInit = revocations.initialize(now, current.data);
  if (revocationInit.success) return { isReady: true, reason: '' };
  return repairRevocations(revocations, epochStore, now);
}

/**
 * Initializes both session stores on a first deployment.
 * @param revocations - Revocation store.
 * @param epochStore - Epoch store.
 * @param now - Current epoch milliseconds.
 * @returns The initialization result.
 */
function initializeFirstStart(
  revocations: SessionRevocationStore, epochStore: SessionEpochStore, now: number,
): { isReady: boolean; reason: string } {
  const revocationInit = revocations.initialize(now);
  if (!revocationInit.success) {
    return sessionStoreFailure(`Session revocation store unavailable: ${revocationInit.message}`);
  }
  const epochInit = epochStore.initialize(now);
  if (!epochInit.success) {
    return sessionStoreFailure(`Session epoch store unavailable: ${epochInit.message}`);
  }
  return { isReady: true, reason: '' };
}

/**
 * Repairs a missing/damaged/stale revocation list by advancing the epoch first.
 * @param revocations - Revocation store.
 * @param epochStore - Epoch store.
 * @param now - Current epoch milliseconds.
 * @returns The initialization result.
 */
function repairRevocations(
  revocations: SessionRevocationStore, epochStore: SessionEpochStore, now: number,
): { isReady: boolean; reason: string } {
  const bumped = epochStore.bump(now);
  if (!bumped.success) {
    return sessionStoreFailure(`Session epoch store cannot advance: ${bumped.message}`);
  }
  const reset = revocations.reset(bumped.data);
  if (!reset.success) {
    return sessionStoreFailure(`Session revocation reset failed: ${reset.message}`);
  }
  return { isReady: true, reason: '' };
}

/**
 * Builds and starts the portal server, logging the bind address, then sweeps
 * the staging leftovers of the runtime stores the portal writes and of the
 * config it saves. The routes and the sweep share one store bag.
 * @param rt - Resolved portal runtime.
 * @param configPath - Path to config.json for the store.
 * @returns The listening Fastify instance.
 */
export async function startPortal(
  rt: IPortalRuntime, configPath: string,
): Promise<FastifyInstance> {
  const stores = openPortalStores();
  const configStore = new PortalConfigStore(configPath);
  const app = await buildPortal(rt, configStore, stores);
  await app.listen({ host: rt.host, port: rt.port });
  const url = `http://${rt.host}:${String(rt.port)}`;
  getLogger().info(`🖥️  Config portal on ${url} (auth mode: ${rt.authMode})`);
  const warnings = bootWarnings(rt);
  for (const warning of warnings) getLogger().warn(warning);
  const logger = getLogger();
  sweepPortalStores(stores, logger, configStore);
  return app;
}
