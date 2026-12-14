/**
 * The offline checks for each config section, in report order. Kept apart
 * from `ConfigValidator` so adding a section does not grow the orchestrator's
 * imports.
 */
import type { IImporterConfig } from '../../Types/Index.js';
import { checkActualOffline } from './ActualOfflineChecker.js';
import { checkBanksOffline } from './BanksOfflineChecker.js';
import { checkNotificationsOffline } from './NotificationsOfflineChecker.js';
import { portalOnOffResults } from './OnOffSettings.js';
import type { IValidationResult } from './ValidationResult.js';

/** Checks one config section offline and returns every result at once. */
export type SectionChecker = (config: IImporterConfig) => IValidationResult[];

/** The offline section checks, in report order: actual, banks, notifications, portal. */
const OFFLINE_SECTION_CHECKERS: readonly SectionChecker[] = [
  checkActualOffline,
  (config: IImporterConfig): IValidationResult[] => checkBanksOffline(config.banks),
  (config: IImporterConfig): IValidationResult[] =>
    checkNotificationsOffline(config.notifications),
  (config: IImporterConfig): IValidationResult[] => portalOnOffResults(config.portal),
];

export default OFFLINE_SECTION_CHECKERS;
