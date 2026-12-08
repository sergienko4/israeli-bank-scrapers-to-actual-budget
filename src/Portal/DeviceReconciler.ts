/**
 * Keeps the push-device registry in step with the sign-ins that made it. A
 * device is dropped once the portal's sign-in settings differ from the ones it
 * was registered under, or once the app sign-in that registered it has ended,
 * so the importer stops notifying a phone that was signed out.
 */

import { createHmac } from 'node:crypto';

import { getLogger } from '../Logger/Index.js';
import type { IDeviceRecord } from '../Services/Notifications/DeviceTokenRecords.js';
import type DeviceTokenStore from '../Services/Notifications/DeviceTokenStore.js';
import type { Procedure } from '../Types/Index.js';
import { fail, succeed } from '../Types/Index.js';
import { errorMessage } from '../Utils/Index.js';
import FamilyCheck from './FamilyCheck.js';
import { credentialFingerprint, type IPortalRuntime } from './PortalRuntime.js';
import type { FamilyStatus } from './PortalTokenAuth.js';

/** How long after a pass starts an authorized API request runs the next one. */
export const DEVICE_RECHECK_MS = 15 * 60 * 1000;

/**
 * Tags a device registration with the portal's sign-in settings: the
 * credentials and the auth mode. The tag is keyed with the session secret, so
 * the stored file reveals nothing about the credentials it was derived from.
 * @param rt - Live runtime carrying the secret and the current settings.
 * @returns 64 lowercase hex characters.
 */
export function deviceCredentialTag(rt: IPortalRuntime): string {
  const material = `${credentialFingerprint(rt)}|${rt.authMode}`;
  return createHmac('sha256', rt.sessionSecret).update(material).digest('hex');
}

/**
 * Whether a device has outlived what it was registered under.
 * @param record - The device.
 * @param tag - The tag of the current sign-in settings.
 * @param families - This pass's sign-in checks.
 * @returns True when the settings changed or its sign-in ended.
 */
function isOutlived(record: IDeviceRecord, tag: string, families: FamilyCheck): boolean {
  if (record.credentialTag !== tag) return true;
  return record.familyId !== null && families.hasEnded(record.familyId);
}

/**
 * Reports what a pass kept and dropped.
 * @param removed - How many devices were dropped.
 * @param unchecked - How many were kept because their sign-in could not be checked.
 * @returns The pass's outcome.
 */
function reportPass(removed: number, unchecked: number): Procedure<{ removed: number }> {
  const logger = getLogger();
  if (unchecked > 0) {
    const context = { event: 'device-reconcile-skipped', kept: unchecked };
    logger.warn('Kept push devices whose app sign-in could not be checked', context);
  }
  if (removed > 0) {
    const context = { event: 'device-reconcile', removed };
    logger.info(`Dropped ${String(removed)} push device(s) whose sign-in ended`, context);
  }
  return succeed({ removed });
}

/** What a reconcile reads and writes. */
export interface IDeviceReconcilerDeps {
  /** Opens the device registry. */
  readonly devices: () => DeviceTokenStore;
  /** Says whether an app sign-in is still live. */
  readonly familyStatus: FamilyStatus;
}

/**
 * Drops the devices that outlived their sign-in. The portal runs it at boot
 * and after every config save, and before an authorized API request once a
 * pass is due: no pass has completed, or the last one to complete ran under
 * other settings, or the last pass started {@link DEVICE_RECHECK_MS} ago.
 * The re-check catches sign-ins that expired, a removal that failed at
 * revoke, and devices kept while their sign-in could not be checked.
 */
export default class DeviceReconciler {
  private _lastTag: string | null = null;
  private _lastPassAt = 0;

  /**
   * Binds the reconciler to the device registry and the family checker.
   * @param _deps - The registry opener and the live family checker.
   */
  constructor(private readonly _deps: IDeviceReconcilerDeps) {}

  /**
   * Drops every device registered under other sign-in settings or by an
   * ended sign-in. Never throws: a failure is logged, and the pass runs
   * again at the next request that finds one due (see `syncIfDue`).
   * @param rt - The live runtime.
   * @returns How many devices were dropped, or the logged failure.
   */
  public reconcile(rt: IPortalRuntime): Procedure<{ removed: number }> {
    const tag = deviceCredentialTag(rt);
    this._lastPassAt = Date.now();
    try {
      const outcome = this.sweep(tag);
      this._lastTag = tag;
      return outcome;
    } catch (error: unknown) {
      const message = `Could not drop the push devices of ended sign-ins: ${errorMessage(error)}`;
      getLogger().error(message, { event: 'device-reconcile-failed' });
      return fail(message);
    }
  }

  /**
   * Reconciles when a pass is due: no pass has completed, or the last one to
   * complete ran under other settings, or the last pass started
   * {@link DEVICE_RECHECK_MS} ago.
   * @param rt - The live runtime.
   * @returns Nothing.
   */
  public syncIfDue(rt: IPortalRuntime): void {
    const isRecheckDue = Date.now() - this._lastPassAt >= DEVICE_RECHECK_MS;
    if (isRecheckDue || deviceCredentialTag(rt) !== this._lastTag) this.reconcile(rt);
  }

  /**
   * Drops the outlived devices in one write, and reports the pass.
   * @param tag - The tag of the current sign-in settings.
   * @returns How many devices were dropped.
   */
  private sweep(tag: string): Procedure<{ removed: number }> {
    const families = new FamilyCheck(this._deps.familyStatus);
    const store = this._deps.devices();
    const removed = store.removeWhere((record) => isOutlived(record, tag, families));
    return reportPass(removed, families.unchecked);
  }
}
