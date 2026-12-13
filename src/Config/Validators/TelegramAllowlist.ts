/**
 * Validation of `notifications.telegram.allowedUserIds`: the numeric Telegram
 * user ids that may control the bot in a group chat.
 *
 * Shared by the boot validator, the offline checker and the Telegram channel
 * validator. The list is checked even when notifications are off, because a
 * bank's 2FA prompt can still go through the Telegram block then.
 */
import type { Procedure } from '../../Types/Index.js';
import { fail, succeed } from '../../Types/Index.js';

/** A Telegram user id written as text: digits only, no sign or leading zero. */
const USER_ID_TEXT = /^[1-9]\d{0,15}$/;

/**
 * Normalizes one `allowedUserIds` entry to the digits of a Telegram user id.
 * @param entry - The configured entry: a number, or text as the portal saves it.
 * @returns The id as text, or false when the entry is not a user id.
 */
function userIdText(entry: unknown): string | false {
  if (typeof entry === 'number') {
    return Number.isSafeInteger(entry) && entry > 0 ? String(entry) : false;
  }
  if (typeof entry !== 'string' || !USER_ID_TEXT.test(entry)) return false;
  const value = Number(entry);
  return Number.isSafeInteger(value) ? entry : false;
}

/**
 * Finds the first `allowedUserIds` entry that is not a distinct user id.
 * @param entries - The configured list.
 * @returns The problem, naming the entry only by its position, or false.
 */
function firstBadUserId(entries: readonly unknown[]): string | false {
  const ids = entries.map((entry) => userIdText(entry));
  const bad = ids.indexOf(false);
  if (bad >= 0) return `entry ${String(bad + 1)} is not a numeric user id`;
  const repeat = ids.findIndex((id, index) => ids.indexOf(id) !== index);
  return repeat >= 0 ? `entry ${String(repeat + 1)} repeats an earlier entry` : false;
}

/**
 * Describes what is wrong with `allowedUserIds`: it must be a list of
 * distinct positive Telegram user ids. Never echoes an entry's value.
 * @param ids - The configured value, if any.
 * @returns The problem, or false when the list is absent or valid.
 */
export function allowedUserIdsProblem(ids: unknown): string | false {
  if (ids === undefined) return false;
  if (!Array.isArray(ids)) return 'Telegram allowedUserIds must be a list of numeric user ids';
  const entries: readonly unknown[] = ids;
  const problem = firstBadUserId(entries);
  return problem === false ? false : `Telegram allowedUserIds ${problem}`;
}

/**
 * Validates `allowedUserIds` for the boot validators.
 * @param ids - The configured value, if any.
 * @returns Procedure success when the list is absent or valid.
 */
export function validateAllowedUserIds(ids: unknown): Procedure<{ valid: true }> {
  const problem = allowedUserIdsProblem(ids);
  return problem === false ? succeed({ valid: true as const }) : fail(problem);
}
