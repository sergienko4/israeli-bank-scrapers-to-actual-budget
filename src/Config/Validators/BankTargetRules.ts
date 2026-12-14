/**
 * The rules for a bank's targets: they must form a non-empty list, and each
 * target must be an object with a UUID actualAccountId, an accounts setting
 * that is "all" or a list of account numbers, and an on/off reconcile.
 * Shared by importer startup and the offline checks, so both refuse the same
 * targets with the same message instead of crashing on them. A refused
 * actualAccountId is not shown, so no text from the config is echoed.
 */
import type { Procedure } from '../../Types/Index.js';
import { fail, succeed } from '../../Types/Index.js';
import { onOffProblem } from './OnOffSettings.js';
import { isValidUUID } from './ValidationResult.js';
import { isJsonObject } from './ValueKind.js';

/** The UUID shown as an example when an actualAccountId is refused. */
const EXAMPLE_UUID = '12345678-1234-1234-1234-123456789abc';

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
 * Describes what is wrong with a target's actualAccountId.
 * @param label - The target's name in messages, such as `discount target 0`.
 * @param id - The configured actualAccountId, possibly malformed.
 * @returns The problem, or false when the id is a UUID.
 */
function targetIdProblem(label: string, id: unknown): string | false {
  if (typeof id !== 'string' || id === '') return `Missing actualAccountId for ${label}`;
  if (isValidUUID(id)) return false;
  return `Invalid actualAccountId format for ${label}. Expected a UUID like "${EXAMPLE_UUID}".`;
}

/**
 * Tells whether a target's accounts setting is "all" or a non-empty list of
 * account numbers. A blank entry matches no account, so it is refused.
 * Spreading the list makes a hole in it an entry that is refused too.
 * @param accounts - The configured accounts setting, possibly malformed.
 * @returns True for "all" or a non-empty list of non-blank strings.
 */
function isAccountFilter(accounts: unknown): boolean {
  if (accounts === 'all') return true;
  if (!Array.isArray(accounts) || accounts.length === 0) return false;
  const entries: readonly unknown[] = accounts;
  return [...entries].every((entry) => typeof entry === 'string' && entry.trim() !== '');
}

/**
 * Describes what is wrong with a target's accounts setting.
 * @param label - The target's name in messages, such as `discount target 0`.
 * @param accounts - The configured accounts setting, possibly malformed.
 * @returns The problem, or false when it is "all" or a list of account numbers.
 */
function targetAccountsProblem(label: string, accounts: unknown): string | false {
  if (isAccountFilter(accounts)) return false;
  return `Invalid accounts for ${label}. Must be "all" or a list of account numbers.`;
}

/**
 * Describes the first problem with one entry of a bank's targets list,
 * checking the entry, then its actualAccountId, accounts and reconcile.
 * An unset or null reconcile means off.
 * @param bankName - Bank key used in the message.
 * @param target - The entry, possibly malformed.
 * @param idx - Zero-based index of the entry.
 * @returns The problem, or false when the target is valid.
 */
export function targetProblem(bankName: string, target: unknown, idx: number): string | false {
  const label = `${bankName} target ${String(idx)}`;
  if (!isJsonObject(target)) return `Invalid target for ${label}. Must be an object.`;
  const idProblem = targetIdProblem(label, target.actualAccountId);
  if (idProblem !== false) return idProblem;
  const accountsProblem = targetAccountsProblem(label, target.accounts);
  if (accountsProblem !== false) return accountsProblem;
  return onOffProblem(label, 'reconcile', target.reconcile);
}
