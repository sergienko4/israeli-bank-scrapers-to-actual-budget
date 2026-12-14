/**
 * Offline checks for the Actual Budget configuration section.
 *
 * Extracted from `ConfigValidator.ts` (PR 3 of the decoupling plan) so each
 * top-level config block has its own checker module. Returns
 * IValidationResult[] instead of throwing so callers can surface every
 * issue at once.
 */
import type { IImporterConfig } from '../../Types/Index.js';
import { actualShapeProblem } from './ConfigShape.js';
import { serverUrlProblem } from './UrlRules.js';
import {
  fail, isValidUUID, type IValidationResult,
pass, } from './ValidationResult.js';

export type { IValidationResult } from './ValidationResult.js';

/**
 * Checks whether the Actual Budget password is set.
 * @param config - The IImporterConfig to inspect.
 * @returns A pass result if the password is present, otherwise fail.
 */
function checkActualPassword(config: IImporterConfig): IValidationResult {
  return config.actual.init.password
    ? pass('actual.password', 'Actual password is set')
    : fail('actual.password', 'ACTUAL_PASSWORD is missing');
}

/**
 * Checks whether the Actual Budget syncId is a valid UUID.
 * @param config - The IImporterConfig to inspect.
 * @returns A pass result if the syncId is a valid UUID, otherwise fail.
 */
function checkActualSyncId(config: IImporterConfig): IValidationResult {
  const { syncId } = config.actual.budget;
  return isValidUUID(syncId)
    ? pass('actual.syncId', 'syncId UUID format valid')
    : fail('actual.syncId', `Invalid syncId: "${syncId}" — expected UUID format`);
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
