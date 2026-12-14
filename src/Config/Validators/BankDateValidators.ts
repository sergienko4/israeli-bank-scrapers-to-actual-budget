/**
 * Validation of a bank's date settings, `daysBack` and `startDate`. Shared by
 * the boot validator and the offline checker, so both refuse the same values
 * with the same message; no message repeats text from the config.
 *
 * Each setting is checked by an entry in a small registry instead of an
 * `if (config.daysBack !== undefined)` / `if (config.startDate)` pair, which
 * the coupling scanner counts as an OCP risk. The entries need both the bank
 * name (for messages) and the bank's config, so they are typed against the
 * small {@link IBankDateContext} tuple.
 */
import type { IBankConfig, Procedure } from '../../Types/Index.js';
import { fail, isFail, succeed } from '../../Types/Index.js';
import { formatDate } from '../../Utils/Index.js';
import type { IBlockValidator } from './IBlockValidator.js';
import shownValue from './ShownValue.js';

/** Fewest days a bank may look back. */
export const MIN_DAYS_BACK = 1;

/** Most days a bank may look back. */
export const MAX_DAYS_BACK = 30;

/** Tuple passed to bank-date validators carrying both the bank name and its config. */
export interface IBankDateContext {
  /** Bank key from the banks map, used in error messages. */
  readonly bankName: string;
  /** The IBankConfig whose date fields are being validated. */
  readonly config: IBankConfig;
}

/**
 * Returns a Date representing exactly one year before today.
 * @returns Date object set to one year ago.
 */
function getOneYearAgo(): Date {
  const d = new Date();
  d.setFullYear(d.getFullYear() - 1);
  return d;
}

/**
 * Validates that daysBack is an integer within the bounds.
 * @param bankName - Bank name used in error messages.
 * @param daysBack - The daysBack value to validate; not always a number in external JSON.
 * @returns Procedure success when value is in range.
 */
function validateDaysBack(bankName: string, daysBack: number): Procedure<{ valid: true }> {
  if (!Number.isInteger(daysBack) || daysBack < MIN_DAYS_BACK || daysBack > MAX_DAYS_BACK) {
    const range = `${String(MIN_DAYS_BACK)} and ${String(MAX_DAYS_BACK)}`;
    const rule = `"daysBack" must be an integer between ${range}`;
    return fail(`${bankName}: ${rule}. Got: ${shownValue(daysBack)}`);
  }
  return succeed({ valid: true as const });
}

/**
 * Validates that a parsed startDate is neither in the future nor older than one year.
 * @param bankName - Bank name used in error messages.
 * @param date - The parsed startDate, shown as the YYYY-MM-DD date the importer uses.
 * @returns Procedure success when the date is within the allowed range.
 */
function checkDateRange(bankName: string, date: Date): Procedure<{ valid: true }> {
  if (date > new Date()) {
    return fail(`startDate cannot be in the future for ${bankName}. Got: ${formatDate(date)}`);
  }
  if (date < getOneYearAgo()) {
    return fail(`${bankName}: startDate too old (>1 year). Got: ${formatDate(date)}`);
  }
  return succeed({ valid: true as const });
}

/**
 * Parses a startDate. `new Date` throws on a JSON object whose `toString` is
 * not a function; such a value counts as unreadable, so no gate throws on it.
 * @param startDate - The startDate as written; not always a string in external JSON.
 * @returns The parsed date, or an invalid date when the value cannot be read.
 */
function parseStartDate(startDate: string): Date {
  try {
    return new Date(startDate);
  } catch {
    return new Date(Number.NaN);
  }
}

/**
 * Validates startDate format, ensures it is not in the future, and not older than one year.
 * @param bankName - Bank name used in error messages.
 * @param startDate - The startDate string (YYYY-MM-DD) to validate.
 * @returns Procedure success on valid date, else failure message.
 */
function validateStartDate(bankName: string, startDate: string): Procedure<{ valid: true }> {
  const date = parseStartDate(startDate);
  const dateTimestamp = date.getTime();
  if (Number.isNaN(dateTimestamp)) {
    return fail(`Invalid startDate for ${bankName}. Use YYYY-MM-DD`);
  }
  return checkDateRange(bankName, date);
}

const DAYS_BACK_VALIDATOR: IBlockValidator<IBankDateContext> = {
  name: 'daysBack',
  /**
   * Decides whether the daysBack field should be validated.
   * @param ctx - Bank-date context (bankName + config).
   * @returns True if `ctx.config.daysBack` is defined.
   */
  applies(ctx: IBankDateContext): boolean {
    return ctx.config.daysBack !== undefined;
  },
  /**
   * Validates daysBack when present.
   * @param ctx - Bank-date context (bankName + config).
   * @returns Procedure success when field is absent or valid, else failure.
   */
  validate(ctx: IBankDateContext): Procedure<{ valid: true }> {
    const days = ctx.config.daysBack;
    if (days === undefined) return succeed({ valid: true as const });
    return validateDaysBack(ctx.bankName, days);
  },
};

const START_DATE_VALIDATOR: IBlockValidator<IBankDateContext> = {
  name: 'startDate',
  /**
   * Decides whether the startDate field should be validated.
   * @param ctx - Bank-date context (bankName + config).
   * @returns True if `ctx.config.startDate` is truthy.
   */
  applies(ctx: IBankDateContext): boolean {
    return Boolean(ctx.config.startDate);
  },
  /**
   * Validates startDate when present.
   * @param ctx - Bank-date context (bankName + config).
   * @returns Procedure success when field is absent or valid, else failure.
   */
  validate(ctx: IBankDateContext): Procedure<{ valid: true }> {
    const startDate = ctx.config.startDate;
    if (!startDate) return succeed({ valid: true as const });
    return validateStartDate(ctx.bankName, startDate);
  },
};

/**
 * The date-setting validators, in order: daysBack, then startDate.
 * {@link bankDatesProblem} refuses a truthy pair first, but a daysBack that
 * is set yet falsy (`0`, `null`) still reaches this list beside a startDate;
 * daysBack runs first, so its refusal is the one reported for such a pair.
 */
const BANK_DATE_VALIDATORS: readonly IBlockValidator<IBankDateContext>[] = [
  DAYS_BACK_VALIDATOR,
  START_DATE_VALIDATOR,
];

/**
 * Runs the date-setting validators in order and keeps the first refusal.
 * @param ctx - Bank-date context (bankName + config).
 * @returns The first refusal message, or false when every applicable setting is valid.
 */
function firstDateProblem(ctx: IBankDateContext): string | false {
  for (const validator of BANK_DATE_VALIDATORS) {
    if (!validator.applies(ctx)) continue;
    const result = validator.validate(ctx);
    if (isFail(result)) return result.message;
  }
  return false;
}

/**
 * Describes what is wrong with a bank's date settings: both set, or either
 * one invalid. Neither set is allowed (the importer then fetches about a year).
 * @param bankName - Bank name used in the message.
 * @param config - The bank's config, whose date settings may be malformed.
 * @returns The problem, or false when the date settings are allowed.
 */
export function bankDatesProblem(bankName: string, config: IBankConfig): string | false {
  if (config.startDate && config.daysBack) {
    return `${bankName}: cannot use both "startDate" and "daysBack". Choose one.`;
  }
  return firstDateProblem({ bankName, config });
}

/**
 * Validates a bank's date settings for the boot validators.
 * @param bankName - Bank name used in the message.
 * @param config - The bank's config.
 * @returns Procedure success when the date settings are allowed.
 */
export function validateBankDates(
  bankName: string, config: IBankConfig,
): Procedure<{ valid: true }> {
  const problem = bankDatesProblem(bankName, config);
  return problem === false ? succeed({ valid: true as const }) : fail(problem);
}
