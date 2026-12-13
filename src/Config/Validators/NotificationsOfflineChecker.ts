/**
 * Offline checks for the notifications configuration section.
 *
 * Extracted from `ConfigValidator.ts` (PR 3 of the decoupling plan).
 * Skips the channel checks when notifications are disabled — caller does not
 * need to guard against that case — but still checks Telegram's
 * `allowedUserIds`, which a bank's 2FA prompt can use either way.
 */
import type { IImporterConfig, INotificationConfig } from '../../Types/Index.js';
import { hasNotificationChannel, NO_NOTIFICATION_CHANNEL_MESSAGE } from './NotificationChannel.js';
import { allowedUserIdsProblem } from './TelegramAllowlist.js';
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
 * Validates webhook URL presence and format offline.
 * @param wh - The webhook config to check.
 * @returns A IValidationResult for the webhook URL.
 */
function checkWebhookOffline(
  wh: NonNullable<INotificationConfig['webhook']>
): IValidationResult {
  if (!wh.url) return fail('webhook.url', 'Webhook URL is missing');
  return wh.url.startsWith('http')
    ? pass('webhook.url', 'Webhook URL format valid')
    : fail('webhook.url', 'Invalid webhook URL — must start with http://');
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
 * Runs offline notification checks when notifications are enabled. Requires at
 * least one channel (Telegram or webhook) once enabled, so an enabled block with
 * no configured channel is reported as misconfigured rather than silently no-op.
 * When disabled, only a malformed Telegram `allowedUserIds` is reported.
 * @param notifications - Optional notifications config block to check.
 * @returns Array of IValidationResult objects for Telegram and webhook.
 */
export function checkNotificationsOffline(
  notifications?: IImporterConfig['notifications']
): IValidationResult[] {
  if (!notifications?.enabled) return disabledAllowlistResults(notifications?.telegram);
  if (!hasNotificationChannel(notifications)) {
    return [fail('notifications', NO_NOTIFICATION_CHANNEL_MESSAGE)];
  }
  return aggregateChannelResults(notifications);
}
