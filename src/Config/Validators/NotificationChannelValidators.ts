/**
 * Validators for notification channels (telegram, webhook).
 *
 * Iterated by `validateNotifications` in `ConfigLoaderValidator.ts` instead
 * of the legacy `if (config.telegram) ... if (config.webhook) ...` chain.
 * Adding a new channel is one registry entry — no edits to the dispatcher.
 *
 * Each registry entry applies its channel's rules in startup's order, so the
 * dispatcher has zero channel-specific knowledge. The rules themselves live
 * in `NotificationRules.ts`, `TelegramAllowlist.ts` and `UrlRules.ts`, which
 * `--validate` and the portal share.
 */
import type { INotificationConfig, Procedure } from '../../Types/Index.js';
import { fail, succeed } from '../../Types/Index.js';
import type { IBlockValidator } from './IBlockValidator.js';
import {
  botTokenProblem, chatIdProblem, messageFormatProblem, showTransactionsProblem,
  webhookFormatProblem,
} from './NotificationRules.js';
import { allowedUserIdsProblem } from './TelegramAllowlist.js';
import { webhookUrlProblem } from './UrlRules.js';

/**
 * Refuses with the first problem, in the order given.
 * @param problems - Each rule's problem, or false when the rule passes.
 * @returns The first problem as a failure, else success.
 */
function firstProblem(...problems: (string | false)[]): Procedure<{ valid: true }> {
  const problem = problems.find((candidate): candidate is string => candidate !== false);
  return problem === undefined ? succeed({ valid: true as const }) : fail(problem);
}

/**
 * Validates the Telegram channel: botToken, chatId, messageFormat,
 * showTransactions, then allowedUserIds.
 * @param telegram - The Telegram block to validate.
 * @returns Procedure success on valid config, else the first failure.
 */
function validateTelegramConfig(
  telegram: NonNullable<INotificationConfig['telegram']>
): Procedure<{ valid: true }> {
  const token = botTokenProblem(telegram.botToken);
  const chat = chatIdProblem(telegram.chatId);
  const format = messageFormatProblem(telegram.messageFormat);
  const show = showTransactionsProblem(telegram.showTransactions);
  const allowlist = allowedUserIdsProblem(telegram.allowedUserIds);
  return firstProblem(token, chat, format, show, allowlist);
}

/**
 * Validates the webhook channel: its URL, then its format.
 * @param webhook - The webhook block to validate.
 * @returns Procedure success on valid config, else the first failure.
 */
function validateWebhookConfig(
  webhook: NonNullable<INotificationConfig['webhook']>
): Procedure<{ valid: true }> {
  const url = webhookUrlProblem(webhook.url);
  const format = webhookFormatProblem(webhook.format);
  return firstProblem(url, format);
}

const TELEGRAM_CHANNEL_VALIDATOR: IBlockValidator<INotificationConfig> = {
  name: 'telegram',
  /**
   * Decides whether the telegram channel should be validated.
   * @param config - The parent INotificationConfig.
   * @returns True if `config.telegram` is truthy.
   */
  applies(config: INotificationConfig): boolean {
    return Boolean(config.telegram);
  },
  /**
   * Validates the telegram block when present.
   * @param config - The parent INotificationConfig.
   * @returns Procedure success when block is absent or valid, else failure.
   */
  validate(config: INotificationConfig): Procedure<{ valid: true }> {
    const block = config.telegram;
    if (!block) return succeed({ valid: true as const });
    return validateTelegramConfig(block);
  },
};

const WEBHOOK_CHANNEL_VALIDATOR: IBlockValidator<INotificationConfig> = {
  name: 'webhook',
  /**
   * Decides whether the webhook channel should be validated.
   * @param config - The parent INotificationConfig.
   * @returns True if `config.webhook` is truthy.
   */
  applies(config: INotificationConfig): boolean {
    return Boolean(config.webhook);
  },
  /**
   * Validates the webhook block when present.
   * @param config - The parent INotificationConfig.
   * @returns Procedure success when block is absent or valid, else failure.
   */
  validate(config: INotificationConfig): Procedure<{ valid: true }> {
    const block = config.webhook;
    if (!block) return succeed({ valid: true as const });
    return validateWebhookConfig(block);
  },
};

/**
 * Registry of notification-channel validators iterated by validateNotifications.
 *
 * Legacy order preserved (telegram → webhook) so failure messages remain stable.
 */
const NOTIFICATION_CHANNEL_VALIDATORS: readonly IBlockValidator<INotificationConfig>[] = [
  TELEGRAM_CHANNEL_VALIDATOR,
  WEBHOOK_CHANNEL_VALIDATOR,
];

export default NOTIFICATION_CHANNEL_VALIDATORS;
