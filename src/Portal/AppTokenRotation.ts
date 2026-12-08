/**
 * The contract of a gated refresh-token rotation: the caller's gate decides,
 * inside the rotation's own read and before anything is saved, whether the
 * presented record may rotate, so a refusal leaves the file untouched.
 */

import type { Procedure } from '../Types/Index.js';
import { succeed } from '../Types/Index.js';
import type { IAppTokenRecord } from './AppTokenRecords.js';

/** Decides whether the presented record may rotate, and with what. */
export type RotationGate<T> = (record: IAppTokenRecord) => Procedure<T>;

/** What one gated rotation runs with. */
export interface IRotationCall<T> {
  readonly gate: RotationGate<T>;
  /** Current epoch milliseconds. */
  readonly now: number;
}

/** A rotated token, returned to the client exactly once, and what its gate admitted. */
export interface IGatedRotation<T> {
  record: IAppTokenRecord;
  token: string;
  admitted: T;
}

/**
 * Admits every record, for a rotation nothing else has to agree to.
 * @returns A success.
 */
export function admitAll(): Procedure<true> {
  return succeed(true as const);
}
