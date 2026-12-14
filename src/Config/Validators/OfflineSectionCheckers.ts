/**
 * The offline checks for each config section, in report order. Kept apart
 * from `ConfigValidator` so adding a section does not grow the orchestrator's
 * imports.
 */
import type { IImporterConfig } from '../../Types/Index.js';
import { isFail } from '../../Types/Index.js';
import { checkActualOffline } from './ActualOfflineChecker.js';
import { checkBanksOffline } from './BanksOfflineChecker.js';
import { configObjectProblem } from './ConfigShape.js';
import { checkNotificationsOffline } from './NotificationsOfflineChecker.js';
import { SPENDING_WATCH_BLOCK_VALIDATOR } from './OptionalSectionValidators.js';
import { portalBlockResults } from './PortalShape.js';
import { fail, type IValidationResult } from './ValidationResult.js';

/** Checks one config section offline and returns every result at once. */
export type SectionChecker = (config: IImporterConfig) => IValidationResult[];

/**
 * Checks the spending watch rules with startup's rules, so the report refuses
 * every rule startup would refuse, with the same message.
 * @param config - The config whose spendingWatch block to check.
 * @returns One fail result for the first refused rule, else none.
 */
function checkSpendingWatchOffline(config: IImporterConfig): IValidationResult[] {
  if (!SPENDING_WATCH_BLOCK_VALIDATOR.applies(config)) return [];
  const result = SPENDING_WATCH_BLOCK_VALIDATOR.validate(config);
  return isFail(result) ? [fail('spendingWatch', result.message)] : [];
}

/**
 * The offline section checks, in report order: actual, banks, notifications,
 * spendingWatch, portal.
 */
const OFFLINE_SECTION_CHECKERS: readonly SectionChecker[] = [
  checkActualOffline,
  (config: IImporterConfig): IValidationResult[] => checkBanksOffline(config.banks),
  (config: IImporterConfig): IValidationResult[] =>
    checkNotificationsOffline(config.notifications),
  checkSpendingWatchOffline,
  (config: IImporterConfig): IValidationResult[] => portalBlockResults(config.portal),
];

/**
 * Runs every offline section check. A config that is not an object gets one
 * result, and none of its sections is read.
 * @param config - The parsed config; external JSON, so it may not be an object.
 * @returns Every result, in report order.
 */
export default function checkConfigOffline(config: IImporterConfig): IValidationResult[] {
  const problem = configObjectProblem(config);
  if (problem !== false) return [fail('config', problem)];
  return OFFLINE_SECTION_CHECKERS.flatMap((check) => check(config));
}
