/**
 * Boot-time initialization of the durable session stores. Kept out of the
 * server assembly so the fail-closed rules for a lost epoch or revocation file
 * live beside the stores they judge.
 */
import ConfigurationError from '../Errors/ConfigurationError.js';
import { getLogger } from '../Logger/Index.js';
import type { Procedure } from '../Types/Index.js';
import { fail, succeed } from '../Types/ProcedureHelpers.js';
import type { IPortalStores } from './PortalStores.js';
import type SessionEpochStore from './SessionEpochStore.js';
import type SessionRevocationStore from './SessionRevocationStore.js';

/**
 * Requires both session stores to initialize, throwing otherwise.
 * @param stores - The portal's runtime stores.
 * @param now - Current epoch milliseconds.
 * @returns Confirmation that the stores are ready.
 */
export default function requireSessionStores(
  stores: IPortalStores, now: number,
): { ready: true } {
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
 *
 * <p>A missing epoch is only a first deployment while the revocation file is
 * missing or still carries its bootstrap marker. Once bootstrap has completed,
 * losing the epoch is damage: recreating it from the clock could lower the
 * established cutoff and revive logged-out cookies, so the portal refuses to
 * start instead.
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
  const current = epochStore.current();
  if (!current.success) return sessionStoreFailure('Session epoch store is unreadable');
  return initializeExistingStores(revocations, epochStore, { epoch: current.data, now });
}

/** The boot target epoch and the listed tombstone bound. */
interface IExistingBounds {
  readonly target: number;
  readonly bound: number;
}

/**
 * Reads the boot bounds and chooses the epoch to reconcile.
 *
 * <p>A marker newer than the epoch means the list may have lost tombstones.
 * Cut past both the durable and listed bounds instead of just the marker, so a
 * restart cannot clear the guard rejection while an omitted cookie revives.
 * Expired tombstones still contribute their issue time to the durable bound.
 * @param revocations - Revocation store.
 * @param epochStore - Epoch store.
 * @param state - Persisted epoch and current time.
 * @param state.epoch - Persisted epoch.
 * @param state.now - Current epoch milliseconds.
 * @returns Procedure with the target epoch and listed bound, or a failure.
 */
function readExistingBounds(
  revocations: SessionRevocationStore, epochStore: SessionEpochStore,
  state: { epoch: number; now: number },
): Procedure<IExistingBounds> {
  const marker = revocations.marker();
  if (!marker.success) return fail('Session revocation store has no epoch marker');
  const live = revocations.latestIssuedAt(state.now);
  if (!live.success) return fail('Session revocation store is unreadable');
  const expired = revocations.expiredIssuedAt(state.now);
  if (!expired.success) return fail('Session revocation store is unreadable');
  const listed = Math.max(live.data, expired.data.bound);
  const durable = epochStore.revokedThrough();
  if (!durable.success) return fail('Session epoch store is unreadable');
  if (marker.data <= state.epoch) {
    return succeed({ target: state.epoch, bound: listed });
  }
  const floor = Math.max(state.epoch, marker.data, durable.data, listed);
  return succeed({ target: floor + 1, bound: listed });
}

/**
 * Brings an existing epoch and revocation file into a consistent state.
 * @param revocations - Revocation store.
 * @param epochStore - Epoch store.
 * @param state - Persisted epoch and current time.
 * @param state.epoch - Persisted epoch.
 * @param state.now - Current epoch milliseconds.
 * @returns The initialization result.
 */
function initializeExistingStores(
  revocations: SessionRevocationStore, epochStore: SessionEpochStore,
  state: { epoch: number; now: number },
): { isReady: boolean; reason: string } {
  const { epoch, now } = state;
  const revocationInit = revocations.initialize(now, epoch);
  if (!revocationInit.success) {
    return sessionStoreFailure('Session revocation store cannot be recovered safely');
  }
  const bounds = readExistingBounds(revocations, epochStore, state);
  if (!bounds.success) return sessionStoreFailure(bounds.message);
  const reconciled = epochStore.reconcile(bounds.data.target, bounds.data.bound);
  if (!reconciled.success) return sessionStoreFailure('Session epoch store is unreadable');
  const completed = revocations.completeBootstrap(now);
  if (!completed.success) return sessionStoreFailure('Session revocation store is unreadable');
  return { isReady: true, reason: '' };
}

/**
 * Initializes both session stores on a confirmed first deployment.
 * @param revocations - Revocation store.
 * @param epochStore - Epoch store.
 * @param now - Current epoch milliseconds.
 * @returns The initialization result.
 */
function initializeFirstStart(
  revocations: SessionRevocationStore, epochStore: SessionEpochStore, now: number,
): { isReady: boolean; reason: string } {
  const revocationExists = revocations.exists(now);
  if (!revocationExists.success) {
    return sessionStoreFailure('Session revocation store is unreadable');
  }
  if (revocationExists.data) {
    const bootstrap = revocations.isBootstrap(now);
    if (!bootstrap.success) return sessionStoreFailure('Session revocation store is unreadable');
    if (!bootstrap.data) {
      return sessionStoreFailure('Session epoch store is missing after deployment');
    }
  }
  return createFirstStores(revocations, epochStore, now);
}

/**
 * Creates the epoch and revocation files on a confirmed first deployment.
 * @param revocations - Revocation store.
 * @param epochStore - Epoch store.
 * @param now - Current epoch milliseconds.
 * @returns The initialization result.
 */
function createFirstStores(
  revocations: SessionRevocationStore, epochStore: SessionEpochStore, now: number,
): { isReady: boolean; reason: string } {
  const revocationInit = revocations.initializeBootstrap(now);
  if (!revocationInit.success) {
    return sessionStoreFailure(`Session revocation store unavailable: ${revocationInit.message}`);
  }
  const bounds = firstStartBounds(revocations, now);
  if (!bounds.success) {
    return sessionStoreFailure('Session revocation store is unreadable');
  }
  if (!createFirstEpoch(epochStore, now, bounds)) {
    return sessionStoreFailure('Session epoch store unavailable');
  }
  const completed = revocations.completeBootstrap(now);
  if (!completed.success) return sessionStoreFailure('Session revocation store is unreadable');
  return { isReady: true, reason: '' };
}

/** First-start bounds read from the revocation file. */
type FirstStartBounds =
  | { readonly success: true; readonly minimum: number; readonly bound: number }
  | { readonly success: false };

/**
 * Reads the first-start epoch floor and revoked bound from the revocation file.
 * @param revocations - Revocation store.
 * @param now - Current epoch milliseconds.
 * @returns The minimum epoch and bound, or a failure marker.
 */
function firstStartBounds(
  revocations: SessionRevocationStore, now: number,
): FirstStartBounds {
  const marker = revocations.marker();
  if (!marker.success) return { success: false };
  const bound = revocations.latestIssuedAt(now);
  if (!bound.success) return { success: false };
  const minimum = Math.max(marker.data + 1, bound.data + 1);
  return { success: true, minimum, bound: bound.data };
}

/**
 * Creates and reconciles the first-start epoch.
 * @param epochStore - Epoch store.
 * @param now - Current epoch milliseconds.
 * @param bounds - Minimum epoch and revoked bound.
 * @returns True when the epoch was persisted and reconciled.
 */
function createFirstEpoch(
  epochStore: SessionEpochStore, now: number, bounds: FirstStartBounds,
): boolean {
  if (!bounds.success) return false;
  const epochInit = epochStore.initialize(now, bounds.minimum, bounds.bound);
  if (!epochInit.success) return false;
  const reconciled = epochStore.reconcile(bounds.minimum, bounds.bound);
  return reconciled.success;
}
