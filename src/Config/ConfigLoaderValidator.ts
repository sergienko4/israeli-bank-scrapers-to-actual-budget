/**
 * Top-level config-section validators: Actual Budget, server URL, notifications,
 * and spending-watch blocks.
 *
 * Bank-specific validation lives in {@link ./BankConfigValidators.js}; both modules
 * are re-exported here so existing importers of `ConfigLoaderValidator.js` keep their
 * import paths unchanged. All functions return Procedure<{ valid: true }> — succeed if
 * OK, fail with an error message.
 */
import type {
IImporterConfig, INotificationConfig,
ISpendingWatchRule, Procedure} from '../Types/Index.js';
import { fail, isFail, succeed } from '../Types/Index.js';
import { actualPasswordProblem, syncIdProblem } from './Validators/ActualRules.js';
import { actualShapeProblem, banksShapeProblem, configObjectProblem } from './Validators/ConfigShape.js';
import { hasNotificationChannel, NO_NOTIFICATION_CHANNEL_MESSAGE } from './Validators/NotificationChannel.js';
import NOTIFICATION_CHANNEL_VALIDATORS from './Validators/NotificationChannelValidators.js';
import { notificationOnOffResults } from './Validators/OnOffSettings.js';
import { validateAllowedUserIds } from './Validators/TelegramAllowlist.js';
import { serverUrlProblem } from './Validators/UrlRules.js';
import { isJsonObject, valueKind } from './Validators/ValueKind.js';

export { default as validateBank } from './BankConfigValidators.js';
export { CREDENTIAL_SPECS, type ICredentialSpec } from './BankCredentialSpecs.js';
export { isValidUUID } from './Validators/ValidationResult.js';

/**
 * Describes what is wrong with the shape of the config or its actual
 * section, so no setting is read from a value that is not an object.
 * @param config - The merged config, possibly malformed.
 * @returns The first problem, or false when both are the right shape.
 */
function requiredShapeProblem(config: IImporterConfig): string | false {
  const objectProblem = configObjectProblem(config);
  if (objectProblem !== false) return objectProblem;
  return actualShapeProblem(config.actual);
}

/**
 * Validates the required parts of the config in startup's order: the shape
 * of the config and its actual section, the actual settings, the server URL,
 * then the shape of the banks section. Each bank's own settings are checked
 * by `validateBank`.
 * @param config - The merged config, possibly malformed.
 * @returns Procedure with valid: true on success, or the first failure.
 */
export function validateRequiredSections(config: IImporterConfig): Procedure<{ valid: true }> {
  const shapeProblem = requiredShapeProblem(config);
  if (shapeProblem !== false) return fail(shapeProblem);
  const actualResult = validateActualConfig(config);
  if (isFail(actualResult)) return actualResult;
  const urlResult = validateServerUrl(config.actual.init.serverURL);
  if (isFail(urlResult)) return urlResult;
  const banksProblem = banksShapeProblem(config.banks);
  return banksProblem === false ? succeed({ valid: true as const }) : fail(banksProblem);
}

/**
 * Validates the Actual Budget login settings: the password, then the
 * budget's syncId. The server URL is checked by `validateServerUrl`.
 * @param config - The config whose actual block is validated.
 * @returns Procedure with valid: true on success, or failure message.
 */
export function validateActualConfig(config: IImporterConfig): Procedure<{ valid: true }> {
  const passwordProblem = actualPasswordProblem(config.actual.init.password);
  if (passwordProblem !== false) return fail(passwordProblem);
  const idProblem = syncIdProblem(config.actual.budget.syncId);
  return idProblem === false ? succeed({ valid: true as const }) : fail(idProblem);
}

/**
 * Validates that the Actual server URL is set, is text, and starts with
 * http:// or https://. A refused URL is never shown: it can hold a user name
 * and password.
 * @param url - The configured server URL, possibly malformed.
 * @returns Procedure with valid: true on success, or failure message.
 */
export function validateServerUrl(url: unknown): Procedure<{ valid: true }> {
  const problem = serverUrlProblem(url);
  return problem === false ? succeed({ valid: true as const }) : fail(problem);
}

/**
 * Validates notification settings: the on/off settings first, then the
 * channels (Telegram and webhook) when notifications are enabled, and
 * Telegram's `allowedUserIds` either way.
 *
 * The on/off settings are checked in a disabled block too, because
 * `listenForCommands` also picks the log format. A refused `enabled` stops
 * here, before its value can decide which checks run.
 *
 * A disabled block needs no channel, so its channel checks are skipped,
 * mirroring `checkNotificationsOffline` so the two validators agree on the
 * `enabled` gate. Telegram's `allowedUserIds` is still checked: a bank's 2FA
 * prompt can go through the Telegram block either way, so a malformed list
 * would silently drop the user's code.
 *
 * Iterates {@link NOTIFICATION_CHANNEL_VALIDATORS} instead of an if-chain so
 * adding a new channel (e.g., Slack) does not modify this dispatcher.
 *
 * @param config - The INotificationConfig block to validate.
 * @returns Procedure with valid: true on success, or the first failure.
 */
export function validateNotifications(config: INotificationConfig): Procedure<{ valid: true }> {
  const refusal = notificationOnOffResults(config).at(0);
  if (refusal) return fail(refusal.message);
  if (!config.enabled) return validateAllowedUserIds(config.telegram?.allowedUserIds);
  if (!hasNotificationChannel(config)) {
    return fail(NO_NOTIFICATION_CHANNEL_MESSAGE);
  }
  for (const channel of NOTIFICATION_CHANNEL_VALIDATORS) {
    if (!channel.applies(config)) continue;
    const result = channel.validate(config);
    if (isFail(result)) return result;
  }
  return succeed({ valid: true as const });
}

/**
 * Validates the spending watch rules array.
 * @param rules - Array of ISpendingWatchRule objects to validate.
 * @returns Procedure with valid: true on success, or failure message.
 */
export function validateSpendingWatch(rules: ISpendingWatchRule[]): Procedure<{ valid: true }> {
  if (!Array.isArray(rules)) {
    return fail('spendingWatch must be an array of rules');
  }
  for (let idx = 0; idx < rules.length; idx++) {
    const ruleResult = validateWatchEntry(rules[idx], idx);
    if (isFail(ruleResult)) return ruleResult;
  }
  return succeed({ valid: true as const });
}

/**
 * Refuses a spending watch entry that is not an object before any of its
 * settings is read, then validates the rule.
 * @param rule - The entry; external JSON, so it may not be an object.
 * @param idx - Zero-based index of the rule, used in error messages.
 * @returns Procedure with valid: true on success, or failure message.
 */
function validateWatchEntry(rule: ISpendingWatchRule, idx: number): Procedure<{ valid: true }> {
  if (isJsonObject(rule)) return validateWatchRule(rule, idx);
  return fail(`spendingWatch[${String(idx)}] must be an object. Got: ${valueKind(rule)}`);
}

/**
 * Tells whether an alertFromAmount is zero or below. JSON can hold a value
 * with no number form, such as an object whose `toString` is not a function;
 * comparing it throws, so such a value counts as not positive, and no gate
 * throws on it.
 * @param amount - The configured amount; not always a number in external JSON.
 * @returns True when the amount compares as zero or below, or cannot be compared.
 */
function isNotPositive(amount: number): boolean {
  try {
    return amount <= 0;
  } catch {
    return true;
  }
}

/**
 * Validates a single spending watch rule entry.
 * @param rule - The ISpendingWatchRule to check.
 * @param idx - Zero-based index of the rule, used in error messages.
 * @returns Procedure with valid: true on success, or failure message.
 */
function validateWatchRule(rule: ISpendingWatchRule, idx: number): Procedure<{ valid: true }> {
  if (!rule.alertFromAmount || isNotPositive(rule.alertFromAmount)) {
    return fail(
      `spendingWatch[${String(idx)}]: alertFromAmount is required and must be positive`
    );
  }
  const { numOfDayToCount } = rule;
  if (!numOfDayToCount || !Number.isInteger(numOfDayToCount)
    || numOfDayToCount < 1 || numOfDayToCount > 365) {
    return fail(
      `spendingWatch[${String(idx)}]: numOfDayToCount must be an integer between 1 and 365`
    );
  }
  if (rule.watchPayees !== undefined && !Array.isArray(rule.watchPayees)) {
    return fail(
      `spendingWatch[${String(idx)}]: watchPayees must be an array of strings`
    );
  }
  return succeed({ valid: true as const });
}
