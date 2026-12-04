/**
 * Composition point for the app sign-in routes. The authorize, token and
 * refresh families only work together if they share one authorization-code
 * table and one refresh-token file, so the code table and the store opener are
 * obtained here once and handed to each family. The opener comes from the
 * portal's store bag, the same one the start sweep uses; each request opens
 * the store with the live refresh-token lifetime.
 */

import type { FastifyInstance } from 'fastify';

import type { Procedure } from '../Types/Index.js';
import { AppAuthCodes } from './AppAuthCodes.js';
import { registerAppAuthRoutes, type SessionResolver } from './AppAuthRoutes.js';
import { registerAppRefreshRoutes } from './AppRefreshRoutes.js';
import { registerAppSessionRoutes } from './AppSessionRoutes.js';
import { registerAppTokenRoutes } from './AppTokenRoutes.js';
import type { RuntimeAccessor } from './PortalRuntime.js';
import type { IPortalStores } from './PortalStores.js';
import type { FamilyStatus } from './PortalTokenAuth.js';

/** What the app sign-in routes need. */
export interface IAppRouteDeps {
  /** Accessor returning the current per-request portal runtime. */
  readonly live: RuntimeAccessor;
  /** Resolver reading the browser session from a request. */
  readonly sessionOf: SessionResolver;
  /** The store bag the refresh-token store is opened from. */
  readonly stores: Pick<IPortalStores, 'appTokens'>;
  /** Live refresh-family check shared with the API guard. */
  readonly familyStatus: FamilyStatus;
  /** Earliest issue time for a new access token. */
  readonly issueTime: () => Procedure<number>;
}

/**
 * Registers every app sign-in route against one shared code table and one
 * shared refresh-token store.
 * @param app - Fastify instance to register on.
 * @param deps - The runtime accessor, session resolver, store bag and checks.
 * @returns A marker confirming registration ran.
 */
export default function registerAppRoutes(
  app: FastifyInstance,
  deps: IAppRouteDeps,
): { registered: true } {
  const { live, sessionOf, familyStatus, issueTime } = deps;
  const codes = new AppAuthCodes();
  const openTokens = deps.stores.appTokens;
  registerAppAuthRoutes(app, { live, codes, sessionOf });
  registerAppTokenRoutes(app, { live, codes, openTokens, issueTime });
  registerAppRefreshRoutes(app, { live, openTokens, issueTime });
  registerAppSessionRoutes(app, { live, openTokens, familyStatus });
  return { registered: true };
}
