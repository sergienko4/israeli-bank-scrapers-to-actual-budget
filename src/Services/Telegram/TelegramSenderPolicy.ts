/**
 * Telegram sender policy: decides who may drive the bot — send it commands,
 * press its inline buttons and answer its 2FA prompts.
 *
 * A chat id says where an update came from, not who sent it. In a private
 * chat the two coincide, so that chat's own user may use the bot. In a group
 * any member could otherwise run imports, read the logs and answer a bank's
 * 2FA prompt, so only the users listed in `allowedUserIds` may.
 */

import type { IImporterConfig, ITelegramConfig, ITelegramUser } from '../../Types/Index.js';

/** Configured `allowedUserIds`: numbers, or the digit strings the portal saves. */
export type AllowedUserIds = NonNullable<ITelegramConfig['allowedUserIds']>;

/** The chat an update arrived in and the user who sent it. */
export interface ISenderContext {
  /** The configured chat id. */
  readonly chatId: string;
  /** The sender; Telegram omits it for channel posts. */
  readonly from?: ITelegramUser;
}

/** A private chat's id is its user's positive id; groups are negative, channels `@name`. */
const PRIVATE_CHAT_ID = /^[1-9]\d*$/;

const NO_ALLOWLIST_WARNING = 'Telegram chatId is a group or channel and '
  + 'notifications.telegram.allowedUserIds holds no numeric user id, so the bot ignores '
  + 'every command and 2FA reply sent there. Add the numeric Telegram user ids of the '
  + 'people who may use it (@userinfobot shows yours).';

/**
 * Tells whether an allowlist entry could match a sender: a positive user id
 * within the safe-integer range, as a number or as text, which are the
 * entries the config validator accepts.
 * @param entry - One configured entry, unvalidated.
 * @returns True when the entry is a usable user id.
 */
function isUserIdEntry(entry: unknown): boolean {
  if (typeof entry !== 'number' && typeof entry !== 'string') return false;
  const text = String(entry);
  const value = Number(text);
  return PRIVATE_CHAT_ID.test(text) && Number.isSafeInteger(value);
}

/**
 * Tells whether the allowlist names a user. The scheduler reads its config
 * without validating it, so only the entries the validator accepts count:
 * anything but a list matches nobody, and so does any other entry, such as a
 * nested list whose text is an id.
 * @param allowed - The configured `allowedUserIds`.
 * @param userId - The sender's Telegram user id.
 * @returns True when the list holds the id, as a number or as text.
 */
function isListed(allowed: unknown, userId: number): boolean {
  if (!Array.isArray(allowed)) return false;
  const entries: readonly unknown[] = allowed;
  return entries.some((entry) => isUserIdEntry(entry) && String(entry) === String(userId));
}

/**
 * Decides whether an update's sender may drive the bot. Bots and updates
 * without a sender are refused; an anonymous group admin posts as a bot. A
 * private chat's own user is always allowed, so the list cannot lock them out.
 * @param sender - The chat the update arrived in and its sender.
 * @param allowed - The configured `allowedUserIds`.
 * @returns True when the sender may use the bot.
 */
export function isAuthorizedSender(sender: ISenderContext, allowed?: AllowedUserIds): boolean {
  const from = sender.from;
  if (!from || from.is_bot === true) return false;
  if (isListed(allowed, from.id)) return true;
  return PRIVATE_CHAT_ID.test(sender.chatId) && String(from.id) === sender.chatId;
}

/**
 * Tells whether a bank config asks for 2FA codes, which can arrive as Telegram replies.
 * @param bank - One configured bank, unvalidated.
 * @returns True when the bank has `twoFactorAuth: true`.
 */
function usesTwoFactor(bank: unknown): boolean {
  if (typeof bank !== 'object' || bank === null) return false;
  return 'twoFactorAuth' in bank && bank.twoFactorAuth === true;
}

/**
 * Tells whether the bot acts on what people send to its chat: commands are
 * on, or a bank can send its 2FA prompt there.
 * @param config - The importer config, unvalidated.
 * @returns True when messages in the chat drive the bot.
 */
function chatDrivesTheBot(config: IImporterConfig): boolean {
  const notifications = config.notifications;
  const isListening = notifications?.telegram?.listenForCommands === true;
  if (notifications?.enabled === true && isListening) return true;
  const banks: unknown = config.banks;
  if (typeof banks !== 'object' || banks === null) return false;
  return Object.values(banks).some(usesTwoFactor);
}

/**
 * Tells whether a configured chat id names a group or channel: it is set and
 * is not a private chat's positive user id.
 * @param chatId - The configured chat id, unvalidated.
 * @returns True for a group or channel chat.
 */
function isGroupChat(chatId: unknown): boolean {
  if (typeof chatId !== 'string' || chatId.trim() === '') return false;
  return !PRIVATE_CHAT_ID.test(chatId);
}

/**
 * Tells whether the allowlist names anyone. A list of typos such as `@name`
 * names no one, because no sender's id can match it.
 * @param allowed - The configured `allowedUserIds`, unvalidated.
 * @returns True when some entry is a positive user id.
 */
function listsAUser(allowed: unknown): boolean {
  if (!Array.isArray(allowed)) return false;
  const entries: readonly unknown[] = allowed;
  return entries.some(isUserIdEntry);
}

/**
 * Builds the boot warning for a group or channel chat whose allowlist names
 * no one, where the bot ignores every command and 2FA reply. Never throws,
 * because the scheduler evaluates it on a config nobody has validated yet.
 * @param config - The importer config, unvalidated.
 * @returns The warning text, or false when there is nothing to warn about.
 */
export function groupChatWarning(config: IImporterConfig): string | false {
  const telegram = config.notifications?.telegram;
  if (!telegram || !isGroupChat(telegram.chatId)) return false;
  if (listsAUser(telegram.allowedUserIds)) return false;
  return chatDrivesTheBot(config) ? NO_ALLOWLIST_WARNING : false;
}
