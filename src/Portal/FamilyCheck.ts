/**
 * Checks app sign-ins during one device reconcile: each sign-in's status is
 * read once, and the devices whose sign-in could not be checked are counted.
 */

import type { Procedure } from '../Types/Index.js';
import { isFail } from '../Types/Index.js';
import type { FamilyStatus } from './PortalTokenAuth.js';

/** Reads each sign-in's status once per pass, and counts the devices it could not check. */
export default class FamilyCheck {
  private readonly _known = new Map<string, Procedure<boolean>>();
  private _unchecked = 0;

  /**
   * Binds the check to the live family checker.
   * @param _status - Says whether a family is still live.
   */
  constructor(private readonly _status: FamilyStatus) {}

  /**
   * How many devices were kept because their sign-in could not be checked.
   * @returns The count.
   */
  public get unchecked(): number {
    return this._unchecked;
  }

  /**
   * Whether a sign-in has ended. One that cannot be checked counts as live,
   * so a damaged token file never signs a phone out.
   * @param familyId - The sign-in's refresh-token family.
   * @returns True only when the family is known to have ended.
   */
  public hasEnded(familyId: string): boolean {
    const status = this.statusOf(familyId);
    if (!isFail(status)) return !status.data;
    this._unchecked += 1;
    return false;
  }

  /**
   * Reads a family's status, once per pass.
   * @param familyId - The family to read.
   * @returns The family's liveness, or why it could not be read.
   */
  private statusOf(familyId: string): Procedure<boolean> {
    const known = this._known.get(familyId);
    if (known !== undefined) return known;
    const status = this._status(familyId);
    this._known.set(familyId, status);
    return status;
  }
}
