/**
 * The rules for the Actual Budget login: the server password must be set,
 * and the budget's syncId must be a UUID. Shared by importer startup,
 * `--validate` and the portal, so all refuse the same values with the same
 * message. A refused syncId is never shown.
 */
import { EXAMPLE_UUID, isValidUUID } from './ValidationResult.js';

const PASSWORD_REQUIRED = 'ACTUAL_PASSWORD is required (set via environment variable or config.json)';
const SYNC_ID_REQUIRED = 'ACTUAL_BUDGET_SYNC_ID is required (set via environment variable or config.json)';

/**
 * Describes what is wrong with the Actual server password.
 * @param password - The configured `actual.init.password`, possibly malformed.
 * @returns The problem, or false when the password is set.
 */
export function actualPasswordProblem(password: unknown): string | false {
  return password ? false : PASSWORD_REQUIRED;
}

/**
 * Describes what is wrong with the budget's syncId.
 * @param syncId - The configured `actual.budget.syncId`, possibly malformed.
 * @returns The problem, or false when the syncId is a UUID.
 */
export function syncIdProblem(syncId: unknown): string | false {
  if (!syncId) return SYNC_ID_REQUIRED;
  if (isValidUUID(syncId)) return false;
  return `Invalid ACTUAL_BUDGET_SYNC_ID format. Expected a UUID like "${EXAMPLE_UUID}".`;
}
