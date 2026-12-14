/**
 * Offline checks for the notifications configuration section.
 *
 * Extracted from `ConfigValidator.ts` (PR 3 of the decoupling plan).
 * Checks the on/off settings first, also in a disabled block. Skips the
 * channel checks unless notifications are enabled with `true` — caller does
 * not need to guard against that case — but still checks Telegram's
 * `allowedUserIds`, which a bank's 2FA prompt can use either way.
 */
import type { IImporterConfig, INotificationConfig } from '../../Types/Index.js';
import { hasNotificationChannel, NO_NOTIFICATION_CHANNEL_MESSAGE } from './NotificationChannel.js';
import { notificationOnOffResults } from './OnOffSettings.js';
import { allowedUserIdsProblem } from './TelegramAllowlist.js';
import { webhookUrlProblem } from './UrlRules.js';
import { fail, type IValidationResult,pass } from './ValidationResult.js';

export type { IValidationResult } from './ValidationResult.js';

/**
 * Builds the botToken format validation result.
 * @param tg - The Telegram config whose botToken is checked.
 * @returns Pass when the token matches `<id>:<rest>`, else fail.
 */
function tokenResult(tg: NonNullable<INotificationConfig['telegram']>): IValidationResult {
  const isTokenValid = /^\d+:.+$/.test(tg.botToken);
  return isTokenValid
    ? pass('telegram.botToken', 'Telegram botToken format valid')
    : fail('telegram.botToken',
      'Invalid botToken format — expected "123456:ABCdef..."');
}

/**
 * Builds the chatId presence validation result.
 * @param tg - The Telegram config whose chatId is checked.
 * @returns Pass when chatId is set, else fail.
 */
function chatIdResult(tg: NonNullable<INotificationConfig['telegram']>): IValidationResult {
  return tg.chatId
    ? pass('telegram.chatId', 'Telegram chatId is set')
    : fail('telegram.chatId', 'Telegram chatId is missing');
}

/**
 * Builds the allowedUserIds result when the list is set. Entries are named
 * by position only, never by value.
 * @param tg - The Telegram config, if any.
 * @returns One pass or fail result, or none when the list is absent.
 */
function allowlistResults(tg?: INotificationConfig['telegram']): IValidationResult[] {
  const ids: unknown = tg?.allowedUserIds;
  if (ids === undefined) return [];
  const problem = allowedUserIdsProblem(ids);
  if (problem === false) return [pass('telegram.allowedUserIds', 'Telegram allowedUserIds valid')];
  return [fail('telegram.allowedUserIds', problem)];
}

/**
 * Validates Telegram bot token format, chat ID presence and the allowlist offline.
 * @param tg - The Telegram config to check.
 * @returns Array of IValidationResult objects for botToken, chatId and allowedUserIds.
 */
function checkTelegramOffline(
  tg: NonNullable<INotificationConfig['telegram']>
): IValidationResult[] {
  const token = tokenResult(tg);
  const chat = chatIdResult(tg);
  return [token, chat, ...allowlistResults(tg)];
}

/**
 * Validates the webhook URL offline with startup's rule, so the report
 * refuses every URL startup would refuse, with the same message.
 * @param wh - The webhook config to check.
 * @returns A IValidationResult for the webhook URL.
 */
function checkWebhookOffline(
  wh: NonNullable<INotificationConfig['webhook']>
): IValidationResult {
  const problem = webhookUrlProblem(wh.url);
  return problem === false
    ? pass('webhook.url', 'Webhook URL format valid')
    : fail('webhook.url', problem);
}

/**
 * Aggregates results from all enabled notification channels.
 * @param notifications - Notifications config (already verified as enabled by caller).
 * @returns Combined IValidationResult[] from Telegram and webhook checks.
 */
function aggregateChannelResults(
  notifications: NonNullable<IImporterConfig['notifications']>
): IValidationResult[] {
  const { telegram, webhook } = notifications;
  const telegramResults = telegram ? checkTelegramOffline(telegram) : [];
  const webhookResults = webhook ? [checkWebhookOffline(webhook)] : [];
  return [...telegramResults, ...webhookResults];
}

/**
 * Reports a malformed allowedUserIds while notifications are disabled. A
 * valid list reports nothing, because the rest of the block goes unchecked.
 * @param tg - The Telegram config, if any.
 * @returns The failing result, or none.
 */
function disabledAllowlistResults(tg?: INotificationConfig['telegram']): IValidationResult[] {
  return allowlistResults(tg).filter((result) => result.status === 'fail');
}

/**
 * Runs the channel checks when notifications are enabled with `true`.
 * Requires at least one channel (Telegram or webhook) once enabled, so an
 * enabled block with no configured channel is reported as misconfigured
 * rather than silently no-op. Otherwise only a malformed Telegram
 * `allowedUserIds` is reported; a refused `enabled` is reported by the
 * on/off checks, and importer startup stops there.
 * @param notifications - Optional notifications config block to check.
 * @returns Array of IValidationResult objects for Telegram and webhook.
 */
function channelResults(notifications?: IImporterConfig['notifications']): IValidationResult[] {
  if (notifications?.enabled !== true) return disabledAllowlistResults(notifications?.telegram);
  if (!hasNotificationChannel(notifications)) {
    return [fail('notifications', NO_NOTIFICATION_CHANNEL_MESSAGE)];
  }
  return aggregateChannelResults(notifications);
}

/**
 * Runs the offline notification checks: the on/off settings, then the
 * channel checks.
 * @param notifications - Optional notifications config block to check.
 * @returns The on/off failures, then the Telegram and webhook results.
 */
export function checkNotificationsOffline(
  notifications?: IImporterConfig['notifications']
): IValidationResult[] {
  return [...notificationOnOffResults(notifications), ...channelResults(notifications)];
}
