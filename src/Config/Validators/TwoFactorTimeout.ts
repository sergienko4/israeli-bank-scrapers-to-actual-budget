/**
 * Validation of a bank's `twoFactorTimeout`: the seconds to wait for the
 * one-time code. Shared by the boot validator and the offline checker, so
 * both refuse the same values with the same message.
 *
 * The cap is one scrape attempt: the attempt stops after `scrapingTimeoutMs`,
 * so a longer wait for the code would never take effect.
 */
import type { Procedure } from '../../Types/Index.js';
import { DEFAULT_RESILIENCE_CONFIG, fail, succeed } from '../../Types/Index.js';
import shownValue from './ShownValue.js';

/** Shortest allowed wait for the one-time code, in seconds. */
export const MIN_TWO_FACTOR_TIMEOUT = 1;

/** Longest allowed wait for the one-time code, in seconds. */
export const MAX_TWO_FACTOR_TIMEOUT = DEFAULT_RESILIENCE_CONFIG.scrapingTimeoutMs / 1000;

/**
 * Reports whether a value is a whole number of seconds within the bounds.
 * @param value - The configured value.
 * @returns True when the value is an allowed timeout.
 */
function isAllowedTimeout(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value)
    && value >= MIN_TWO_FACTOR_TIMEOUT && value <= MAX_TWO_FACTOR_TIMEOUT;
}

/**
 * Describes what is wrong with a bank's `twoFactorTimeout`. Unset or null
 * means the 300-second default; any other value must be a whole number of
 * seconds within the bounds.
 * @param bankName - Bank name used in the message.
 * @param value - The configured value, if any.
 * @returns The problem, or false when the value is unset, null or allowed.
 */
export function twoFactorTimeoutProblem(bankName: string, value: unknown): string | false {
  if (value === undefined || value === null || isAllowedTimeout(value)) return false;
  const range = `${String(MIN_TWO_FACTOR_TIMEOUT)} and ${String(MAX_TWO_FACTOR_TIMEOUT)}`;
  const rule = `"twoFactorTimeout" must be an integer between ${range}`;
  return `${bankName}: ${rule}. Got: ${shownValue(value)}`;
}

/**
 * Validates a bank's `twoFactorTimeout` for the boot validators.
 * @param bankName - Bank name used in the message.
 * @param value - The configured value, if any.
 * @returns Procedure success when the value is unset, null or allowed.
 */
export function validateTwoFactorTimeout(
  bankName: string, value: unknown,
): Procedure<{ valid: true }> {
  const problem = twoFactorTimeoutProblem(bankName, value);
  return problem === false ? succeed({ valid: true as const }) : fail(problem);
}
