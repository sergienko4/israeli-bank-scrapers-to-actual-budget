/**
 * The live auth view the portal's routes share: the runtime resolved from the
 * current config, the refresh-family checker and the durable session state.
 * The portal builds it once, so every route judges a request against the same
 * state.
 */

import type PortalConfigStore from './PortalConfigStore.js';
import { type IPortalRuntime, resolveLiveRuntime, type RuntimeAccessor } from './PortalRuntime.js';
import type { IPortalStores } from './PortalStores.js';
import type { FamilyStatus } from './PortalTokenAuth.js';
import SessionState from './SessionState.js';

/** What a route needs to judge a request against the live auth settings. */
export interface IAuthContext {
  /** Returns the runtime for the current config. */
  readonly live: RuntimeAccessor;
  /** Says whether an app sign-in's refresh-token family is still live. */
  readonly familyStatus: FamilyStatus;
  /** Durable revocation/epoch state. */
  readonly state: SessionState;
}

/** Where the auth view is built from. */
export interface IAuthContextSources {
  /** Boot-time portal runtime (source of pinned host/port/secret). */
  readonly boot: IPortalRuntime;
  /** Shared config store providing the live config per request. */
  readonly config: PortalConfigStore;
  /** The portal's runtime stores, the same bag its start sweep uses. */
  readonly stores: IPortalStores;
}

/**
 * Builds a live-runtime accessor over the boot runtime + the store's current
 * config, so every route resolves the up-to-date auth mode + credentials.
 * Host/port/session secret stay boot-pinned (a live server cannot rebind or
 * rotate its cookie key).
 * @param boot - Boot-time runtime (source of pinned host/port/secret).
 * @param store - Config store providing the live config per request.
 * @returns Accessor returning the current per-request portal runtime.
 */
function liveAccessor(boot: IPortalRuntime, store: PortalConfigStore): RuntimeAccessor {
  return () => {
    const current = store.raw();
    return resolveLiveRuntime(boot, current);
  };
}

/**
 * Builds the live refresh-family checker from the portal store bag.
 * @param stores - The portal's runtime stores.
 * @param live - Accessor returning the current runtime.
 * @returns The family checker used by the guard and app routes.
 */
function buildFamilyStatus(
  stores: IPortalStores, live: RuntimeAccessor,
): FamilyStatus {
  return (family) => {
    const rt = live();
    return stores.appTokens(rt.app.refreshTokenTtlDays).familyStatus(family);
  };
}

/**
 * Builds the live auth view the portal's routes share.
 * @param sources - The boot runtime, the config store and the runtime stores.
 * @returns The runtime accessor, the family checker and the durable state.
 */
export default function buildAuthContext(sources: IAuthContextSources): IAuthContext {
  const live = liveAccessor(sources.boot, sources.config);
  const familyStatus = buildFamilyStatus(sources.stores, live);
  const revocations = sources.stores.sessionRevocations();
  const state = new SessionState(revocations, sources.stores.sessionEpoch());
  return { live, familyStatus, state };
}
