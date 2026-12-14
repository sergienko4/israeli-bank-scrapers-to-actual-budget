/**
 * Shared result type + factory helpers for ConfigValidator checks.
 *
 * Extracted from `ConfigValidator.ts` (PR 3 of the decoupling plan) so the
 * top-level validator class stays a thin orchestrator. Every offline /
 * online checker module imports the factories from here, keeping the
 * result shape and labels in one place. Also holds the small rules the boot
 * validator shares with the offline checkers.
 */
import { isJsonObject } from './ValueKind.js';

/** A single check result from config validation. */
export interface IValidationResult {
  /** Whether the check passed, failed, or produced a warning. */
  status: 'pass' | 'fail' | 'warn';
  /** Dotted path identifying the config field checked (e.g. `bank.discount.target[0]`). */
  check: string;
  /** Human-readable description of the result. */
  message: string;
}

/**
 * Creates a passing IValidationResult.
 * @param check - Dotted path of the config field checked.
 * @param message - Description of the passing check.
 * @returns A IValidationResult with status 'pass'.
 */
export function pass(check: string, message: string): IValidationResult {
  return { status: 'pass', check, message };
}

/**
 * Creates a failing IValidationResult.
 * @param check - Dotted path of the config field checked.
 * @param message - Description of the failure.
 * @returns A IValidationResult with status 'fail'.
 */
export function fail(check: string, message: string): IValidationResult {
  return { status: 'fail', check, message };
}

/**
 * Creates a warning IValidationResult.
 * @param check - Dotted path of the config field checked.
 * @param message - Description of the warning.
 * @returns A IValidationResult with status 'warn'.
 */
export function warn(check: string, message: string): IValidationResult {
  return { status: 'warn', check, message };
}

/** Standard UUID text, of any version, in either case. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The UUID shown as an example when a UUID setting is refused. */
export const EXAMPLE_UUID = '12345678-1234-1234-1234-123456789abc';

/**
 * Checks whether a value is a string in the standard UUID format.
 *
 * Shared by the startup and `--validate` checks of `syncId` and
 * `actualAccountId`, so it lives next to the result helpers rather than
 * duplicated in each. Only a string can match: `RegExp.test` would read a
 * hand-edited `["<uuid>"]` as the UUID text and accept it.
 *
 * @param value - The config value to test, of any type.
 * @returns True only for a string in UUID format.
 */
export function isValidUUID(value: unknown): boolean {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

/**
 * Describes what is wrong with a bank's entry in the banks map. The entry
 * comes from external JSON, so it must be checked to be a non-null object,
 * and not a list, before any of its settings is read. Shared by the boot
 * validator and the offline checker, so both refuse it with the same message.
 * @param bankName - Bank key used in the message.
 * @param entry - The bank's entry, possibly malformed.
 * @returns The problem, or false when the entry is an object.
 */
export function bankEntryProblem(bankName: string, entry: unknown): string | false {
  if (isJsonObject(entry)) return false;
  return `${bankName}: config must be a non-null object`;
}
