/**
 * The rules for a bank's targets: they must form a non-empty list, and each
 * target must be an object. Shared by importer startup and the offline
 * checks, so both refuse the same targets with the same message instead of
 * crashing on them.
 */
import type { Procedure } from '../../Types/Index.js';
import { fail, succeed } from '../../Types/Index.js';
import { isJsonObject } from './ValueKind.js';

/**
 * Reads a bank's targets as a non-empty list.
 * @param bankName - Bank key used in the message.
 * @param targets - The bank's targets setting, possibly malformed.
 * @returns The list, or a failure when it is not a non-empty list.
 */
export function readTargetList(bankName: string, targets: unknown): Procedure<readonly unknown[]> {
  if (Array.isArray(targets) && targets.length > 0) return succeed(targets);
  return fail(`No targets configured for ${bankName}. At least one target is required.`);
}

/**
 * Describes what is wrong with one entry of a bank's targets list.
 * @param bankName - Bank key used in the message.
 * @param target - The entry, possibly malformed.
 * @param idx - Zero-based index of the entry.
 * @returns The problem, or false when the entry is an object.
 */
export function targetEntryProblem(bankName: string, target: unknown, idx: number): string | false {
  if (isJsonObject(target)) return false;
  return `Invalid target for ${bankName} target ${String(idx)}. Must be an object.`;
}
