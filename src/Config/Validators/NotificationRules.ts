/**
 * The rules for Telegram's botToken and chatId, and for the settings that
 * pick one of a few values: Telegram's messageFormat and showTransactions,
 * and the webhook's format. Shared by importer startup, `--validate` and the
 * portal, so all refuse the same values with the same message. A refused
 * value is never shown.
 */
import { MESSAGE_FORMATS, SHOW_TRANSACTIONS_OPTIONS, WEBHOOK_FORMATS } from '../../Types/Index.js';

/** A bot token: the bot's numeric id, a colon, then its secret. */
const BOT_TOKEN_FORMAT = /^\d+:.+$/;

/**
 * Tells whether a botToken has the bot token's form. JSON can hold a value
 * with no text form, such as an object whose `toString` is not a function;
 * reading it as text throws, so such a value does not match, and no gate
 * throws on it.
 * @param token - The configured `telegram.botToken`; not always a string in
 *   external JSON.
 * @returns True when the token reads as a bot token.
 */
function matchesTokenFormat(token: string): boolean {
  try {
    return BOT_TOKEN_FORMAT.test(token);
  } catch {
    return false;
  }
}

/**
 * Describes what is wrong with Telegram's botToken.
 * @param token - The configured `telegram.botToken`. JSON can hold another
 *   type here; the pattern reads it as text, as before, and so does the bot
 *   when it builds its address.
 * @returns The problem, or false when the token is set and well-formed.
 */
export function botTokenProblem(token: string): string | false {
  if (!token) return 'Telegram botToken is required';
  if (matchesTokenFormat(token)) return false;
  return 'Invalid botToken format. Expected: "123456789:ABCdef..."';
}

/**
 * Describes what is wrong with Telegram's chatId.
 * @param chatId - The configured `telegram.chatId`, possibly malformed.
 * @returns The problem, or false when the chatId is set.
 */
export function chatIdProblem(chatId: unknown): string | false {
  return chatId ? false : 'Telegram chatId is required';
}

/**
 * Describes what is wrong with a setting that picks one of a few values.
 * A value read as false, such as a missing setting, `null` or `""`, means
 * the default, as the notifiers read it.
 * @param name - The setting's name in the message.
 * @param allowed - The values the setting accepts.
 * @param value - The configured value, possibly malformed.
 * @returns The problem, or false when the value is read as false or allowed.
 */
function choiceProblem(name: string, allowed: readonly string[], value: unknown): string | false {
  if (!value) return false;
  if (typeof value === 'string' && allowed.includes(value)) return false;
  return `Invalid ${name}. Must be one of: ${allowed.join(', ')}`;
}

/**
 * Describes what is wrong with Telegram's messageFormat.
 * @param format - The configured `telegram.messageFormat`, possibly malformed.
 * @returns The problem, or false when the format is unset or allowed.
 */
export function messageFormatProblem(format: unknown): string | false {
  return choiceProblem('messageFormat', MESSAGE_FORMATS, format);
}

/**
 * Describes what is wrong with Telegram's showTransactions.
 * @param show - The configured `telegram.showTransactions`, possibly malformed.
 * @returns The problem, or false when the value is unset or allowed.
 */
export function showTransactionsProblem(show: unknown): string | false {
  return choiceProblem('showTransactions', SHOW_TRANSACTIONS_OPTIONS, show);
}

/**
 * Describes what is wrong with the webhook's format.
 * @param format - The configured `webhook.format`, possibly malformed.
 * @returns The problem, or false when the format is unset or allowed.
 */
export function webhookFormatProblem(format: unknown): string | false {
  return choiceProblem('webhook format', WEBHOOK_FORMATS, format);
}
