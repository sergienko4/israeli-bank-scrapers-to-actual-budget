/**
 * Offline checks for the Actual Budget configuration section.
 *
 * Extracted from `ConfigValidator.ts` (PR 3 of the decoupling plan) so each
 * top-level config block has its own checker module. Returns
 * IValidationResult[] instead of throwing so callers can surface every
 * issue at once.
 */
import type { IImporterConfig } from '../../Types/Index.js';
import { actualPasswordProblem, syncIdProblem } from './ActualRules.js';
import { actualShapeProblem } from './ConfigShape.js';
import { serverUrlProblem } from './UrlRules.js';
import { fail, type IValidationResult, pass } from './ValidationResult.js';

export type { IValidationResult } from './ValidationResult.js';

/**
 * Checks the Actual password with startup's rule, so the offline report
 * refuses every password startup would refuse, with the same message.
 * @param config - The IImporterConfig to inspect.
 * @returns A pass result if the password is set, otherwise fail.
 */
function checkActualPassword(config: IImporterConfig): IValidationResult {
  const problem = actualPasswordProblem(config.actual.init.password);
  return problem === false
    ? pass('actual.password', 'Actual password is set')
    : fail('actual.password', problem);
}

/**
 * Checks the budget's syncId with startup's rule, so the offline report
 * refuses every syncId startup would refuse, with the same message. A
 * refused syncId is never shown.
 * @param config - The IImporterConfig to inspect.
 * @returns A pass result if the syncId is a UUID, otherwise fail.
 */
function checkActualSyncId(config: IImporterConfig): IValidationResult {
  const problem = syncIdProblem(config.actual.budget.syncId);
  return problem === false
    ? pass('actual.syncId', 'syncId UUID format valid')
    : fail('actual.syncId', problem);
}

/**
 * Checks the Actual server URL with startup's rule, so the offline report
 * refuses every URL startup would refuse, with the same message.
 * @param config - The IImporterConfig to inspect.
 * @returns A pass result if the URL is valid, otherwise fail.
 */
function checkActualServerUrl(config: IImporterConfig): IValidationResult {
  const problem = serverUrlProblem(config.actual.init.serverURL);
  return problem === false
    ? pass('actual.serverURL', 'Server URL format valid')
    : fail('actual.serverURL', problem);
}

/**
 * Runs offline checks for the Actual Budget configuration section. A section
 * that is not an object holding `init` and `budget` objects gets one result,
 * and none of its settings is read.
 * @param config - The IImporterConfig whose actual block to check.
 * @returns Array of IValidationResult objects for password, syncId, and serverURL.
 */
export function checkActualOffline(config: IImporterConfig): IValidationResult[] {
  const shapeProblem = actualShapeProblem(config.actual);
  if (shapeProblem !== false) return [fail('actual', shapeProblem)];
  return [
    checkActualPassword(config),
    checkActualSyncId(config),
    checkActualServerUrl(config),
  ];
}
