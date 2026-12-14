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
import {
  botTokenProblem, chatIdProblem, messageFormatProblem, showTransactionsProblem,
  webhookFormatProblem,
} from './NotificationRules.js';
import { notificationOnOffResults } from './OnOffSettings.js';
import { allowedUserIdsProblem } from './TelegramAllowlist.js';
import { webhookUrlProblem } from './UrlRules.js';
import { fail, type IValidationResult,pass } from './ValidationResult.js';

export type { IValidationResult } from './ValidationResult.js';

/**
 * Builds the botToken result with startup's rule and message.
 * @param tg - The Telegram config whose botToken is checked.
 * @returns Pass when the token is set and matches `<id>:<rest>`, else fail.
 */
function tokenResult(tg: NonNullable<INotificationConfig['telegram']>): IValidationResult {
  const problem = botTokenProblem(tg.botToken);
  return problem === false
    ? pass('telegram.botToken', 'Telegram botToken format valid')
    : fail('telegram.botToken', problem);
}

/**
 * Builds the chatId result with startup's rule and message.
 * @param tg - The Telegram config whose chatId is checked.
 * @returns Pass when chatId is set, else fail.
 */
function chatIdResult(tg: NonNullable<INotificationConfig['telegram']>): IValidationResult {
  const problem = chatIdProblem(tg.chatId);
  return problem === false
    ? pass('telegram.chatId', 'Telegram chatId is set')
    : fail('telegram.chatId', problem);
}

/** A setting that picks one of a few values: its check name and its problem, if any. */
type ChoiceCheck = readonly [check: string, problem: string | false];

/**
 * Reports each refused setting that picks one of a few values. An accepted
 * value adds no line, so the report for a valid config is unchanged.
 * @param choices - Each setting's check name and problem.
 * @returns One failing result per refused setting.
 */
function refusedChoices(choices: readonly ChoiceCheck[]): IValidationResult[] {
  return choices.flatMap(([check, problem]) => (problem === false ? [] : [fail(check, problem)]));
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
 * Checks the Telegram block offline with startup's rules: botToken, chatId,
 * messageFormat, showTransactions and the allowlist.
 * @param tg - The Telegram config to check.
 * @returns The botToken and chatId results, any refused choice, then the allowlist result.
 */
function checkTelegramOffline(
  tg: NonNullable<INotificationConfig['telegram']>
): IValidationResult[] {
  const choices = refusedChoices([
    ['telegram.messageFormat', messageFormatProblem(tg.messageFormat)],
    ['telegram.showTransactions', showTransactionsProblem(tg.showTransactions)],
  ]);
  return [tokenResult(tg), chatIdResult(tg), ...choices, ...allowlistResults(tg)];
}

/**
 * Builds the webhook URL result with startup's rule, so the report refuses
 * every URL startup would refuse, with the same message.
 * @param wh - The webhook config whose URL is checked.
 * @returns Pass when the URL is valid, else fail.
 */
function webhookUrlResult(wh: NonNullable<INotificationConfig['webhook']>): IValidationResult {
  const problem = webhookUrlProblem(wh.url);
  return problem === false
    ? pass('webhook.url', 'Webhook URL format valid')
    : fail('webhook.url', problem);
}

/**
 * Checks the webhook block offline with startup's rules: its URL and format.
 * @param wh - The webhook config to check.
 * @returns The URL result, then a failing result if the format is refused.
 */
function checkWebhookOffline(
  wh: NonNullable<INotificationConfig['webhook']>
): IValidationResult[] {
  const choices = refusedChoices([['webhook.format', webhookFormatProblem(wh.format)]]);
  return [webhookUrlResult(wh), ...choices];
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
  const webhookResults = webhook ? checkWebhookOffline(webhook) : [];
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
