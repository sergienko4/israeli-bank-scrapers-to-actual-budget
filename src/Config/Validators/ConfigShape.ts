/**
 * Shape rules for the required parts of the config: the config itself must
 * be an object, `actual` must hold `init` and `budget` objects, and `banks`
 * must be an object keyed by bank name. Shared by importer startup,
 * `--validate` and the portal, so each refuses a malformed part with the
 * same message instead of crashing on it.
 */
import { isJsonObject, valueKind } from './ValueKind.js';

/** Startup's refusal when no bank is configured. */
export const NO_BANKS_MESSAGE =
  'No bank credentials configured. Please set environment variables or use config.json';

/**
 * Describes what is wrong with the config as a whole.
 * @param config - The parsed config, possibly not an object.
 * @returns The problem, or false when the config is an object.
 */
export function configObjectProblem(config: unknown): string | false {
  if (isJsonObject(config)) return false;
  return `Config must be a JSON object. Got: ${valueKind(config)}`;
}

/**
 * Describes what is wrong with one block of the actual section.
 * @param actual - The actual section, already known to be an object.
 * @param key - The block's key: `init` or `budget`.
 * @returns The problem, or false when the block is an object.
 */
function blockProblem(actual: Record<string, unknown>, key: string): string | false {
  const block = actual[key];
  if (isJsonObject(block)) return false;
  return `actual: "${key}" must be an object. Got: ${valueKind(block)}`;
}

/**
 * Describes what is wrong with the shape of the actual section: it must be
 * an object holding `init` and `budget` objects. Their settings are checked
 * elsewhere.
 * @param actual - The actual section, possibly malformed.
 * @returns The first problem, or false when the shape is right.
 */
export function actualShapeProblem(actual: unknown): string | false {
  if (!isJsonObject(actual)) return `"actual" must be an object. Got: ${valueKind(actual)}`;
  const initProblem = blockProblem(actual, 'init');
  if (initProblem !== false) return initProblem;
  return blockProblem(actual, 'budget');
}

/**
 * Describes what is wrong with the banks section: it must be an object keyed
 * by bank name, holding at least one bank. Unset or null means no banks.
 * @param banks - The banks section, possibly malformed.
 * @returns The problem, or false when at least one bank is keyed by name.
 */
export function banksShapeProblem(banks: unknown): string | false {
  if (banks === undefined || banks === null) return NO_BANKS_MESSAGE;
  if (!isJsonObject(banks)) {
    return `"banks" must be an object keyed by bank name. Got: ${valueKind(banks)}`;
  }
  return Object.keys(banks).length === 0 ? NO_BANKS_MESSAGE : false;
}
