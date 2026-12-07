/**
 * Top-level config-section validators: Actual Budget, server URL, notifications,
 * spending-watch, and proxy blocks.
 *
 * Bank-specific validation lives in {@link ./BankConfigValidators.js}; both modules
 * are re-exported here so existing importers of `ConfigLoaderValidator.js` keep their
 * import paths unchanged. All functions return Procedure<{ valid: true }> — succeed if
 * OK, fail with an error message.
 */
import resolveWithin from '../Storage/PathContainment.js';
import type {
IImporterConfig, INotificationConfig, IProxyConfig,
ISpendingWatchRule, Procedure} from '../Types/Index.js';
import { fail, isFail, succeed } from '../Types/Index.js';
import { hasNotificationChannel, NO_NOTIFICATION_CHANNEL_MESSAGE } from './Validators/NotificationChannel.js';
import NOTIFICATION_CHANNEL_VALIDATORS from './Validators/NotificationChannelValidators.js';
import { validateAllowedUserIds } from './Validators/TelegramAllowlist.js';
import { isValidUUID } from './Validators/ValidationResult.js';

export { default as validateBank } from './BankConfigValidators.js';
export { CREDENTIAL_SPECS, type ICredentialSpec } from './BankCredentialSpecs.js';
export { isValidUUID } from './Validators/ValidationResult.js';

/**
 * Validates the Actual Budget section of the config (password, syncId, server URL).
 * @param config - The config whose actual block is validated.
 * @returns Procedure with valid: true on success, or failure message.
 */
export function validateActualConfig(config: IImporterConfig): Procedure<{ valid: true }> {
  if (!config.actual.init.password) {
    return fail(
      'ACTUAL_PASSWORD is required (set via environment variable or config.json)'
    );
  }
  if (!config.actual.budget.syncId) {
    return fail(
      'ACTUAL_BUDGET_SYNC_ID is required (set via environment variable or config.json)'
    );
  }
  if (!isValidUUID(config.actual.budget.syncId)) {
    return fail(
      `Invalid ACTUAL_BUDGET_SYNC_ID format. Expected UUID, got: ${config.actual.budget.syncId}`
    );
  }
  return succeed({ valid: true as const });
}

/**
 * Validates that the Actual server URL starts with http:// or https://.
 * @param url - The server URL string to check.
 * @returns Procedure with valid: true on success, or failure message.
 */
export function validateServerUrl(url: string): Procedure<{ valid: true }> {
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    return fail(
      `Invalid serverURL format. Must start with http:// or https://, got: ${url}`
    );
  }
  return succeed({ valid: true as const });
}

/**
 * Validates notification settings: the channels (Telegram and webhook) when
 * notifications are enabled, and Telegram's `allowedUserIds` either way.
 *
 * A disabled block needs no channel, so its channel checks are skipped,
 * mirroring `checkNotificationsOffline` so the two validators agree on the
 * `enabled` gate. Telegram's `allowedUserIds` is still checked: a bank's 2FA
 * prompt goes through the Telegram block either way, so a malformed list
 * would silently drop the user's code.
 *
 * Iterates {@link NOTIFICATION_CHANNEL_VALIDATORS} instead of an if-chain so
 * adding a new channel (e.g., Slack) does not modify this dispatcher.
 *
 * @param config - The INotificationConfig block to validate.
 * @returns Procedure with valid: true on success, or first channel failure.
 */
export function validateNotifications(config: INotificationConfig): Procedure<{ valid: true }> {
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
    const ruleResult = validateWatchRule(rules[idx], idx);
    if (isFail(ruleResult)) return ruleResult;
  }
  return succeed({ valid: true as const });
}

/**
 * Validates a single spending watch rule entry.
 * @param rule - The ISpendingWatchRule to check.
 * @param idx - Zero-based index of the rule, used in error messages.
 * @returns Procedure with valid: true on success, or failure message.
 */
function validateWatchRule(rule: ISpendingWatchRule, idx: number): Procedure<{ valid: true }> {
  if (!rule.alertFromAmount || rule.alertFromAmount <= 0) {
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

/**
 * Validates the proxy configuration server URL format.
 * @param proxy - The IProxyConfig to validate.
 * @returns Procedure with valid: true on success, or failure message.
 */
export function validateProxy(proxy: IProxyConfig): Procedure<{ valid: true }> {
  if (!proxy.server) {
    return fail('proxy.server is required when proxy is configured');
  }
  const validPrefixes = ['socks5://', 'socks4://', 'http://', 'https://'];
  if (!validPrefixes.some(prefix => proxy.server.startsWith(prefix))) {
    return fail(
      'Invalid proxy.server format. Must start with socks5://, socks4://, http://, or https://'
    );
  }
  return succeed({ valid: true as const });
}


/**
 * Validates that `actual.init.dataDir` stays under the owner-controlled base.
 * @param dataDir - Configured data directory.
 * @returns Procedure success with the canonical path when contained, else a
 * path-free failure.
 */
export function validateDataDirContainment(
  dataDir?: string,
): Procedure<{ valid: true; resolved: string }> {
  const base = process.env.ACTUAL_DATA_DIR || './data';
  const trimmed = typeof dataDir === 'string' ? dataDir.trim() : '';
  const candidate = trimmed || './data';
  try {
    const resolved = resolveWithin(base, candidate);
    return succeed({ valid: true as const, resolved });
  } catch {
    return fail('actual.init.dataDir is outside the allowed data directory');
  }
}
