/**
 * TelegramHtml — pure HTML/text utilities for the Telegram channel.
 *
 * Extracted from {@link TelegramNotifier} (PR 5) so HTML truncation,
 * unclosed-tag handling, and small validators are testable in isolation.
 * No I/O, no class state — every export is a pure function.
 */

import type { InlineKeyboard } from './TelegramApiClient.js';

const MAX_MESSAGE_LENGTH = 4096;
const TRUNCATE_RESERVE = 30;
const TRUNCATED_SUFFIX = '\n\n... (truncated)';
/** Longest entity part a cut can split: `&`, `#` and ten name or digit characters. */
const ENTITY_PART_LENGTH = 12;
/** An entity cut short at the end of the text: no `;` follows the `&`. */
const PARTIAL_ENTITY_END = /&#?[\da-z]{0,10}$/i;
/** The rest of an entity at the start of the text, through its `;`. */
const ENTITY_REST = /^[\d#a-z]{0,11};/i;
const MAX_DESCRIPTION_LENGTH = 256;
const COMMAND_PATTERN = /^[a-z0-9_]{1,32}$/;
const OTP_MIN_DIGITS = 4;
const OTP_MAX_DIGITS = 8;

/**
 * Truncates an HTML message to Telegram's 4096-character limit, never inside
 * a tag or an entity, and closes any tags left open by the cut.
 *
 * @param text - The HTML-formatted message body.
 * @returns Message of length ≤ 4096 with all tags balanced.
 */
export function truncateMessage(text: string): string {
  if (text.length <= MAX_MESSAGE_LENGTH) return text;
  let limit = MAX_MESSAGE_LENGTH - TRUNCATE_RESERVE;
  let result = closeTruncatedHead(text, limit);
  while (result.length > MAX_MESSAGE_LENGTH) {
    limit -= result.length - MAX_MESSAGE_LENGTH;
    result = closeTruncatedHead(text, limit);
  }
  return result;
}

/**
 * Keeps the first `limit` characters of a message, marks it truncated, and
 * closes the tags the cut left open.
 *
 * @param text - The HTML-formatted message body.
 * @param limit - Characters to keep before trimming a cut tag or entity.
 * @returns The truncated message; closing tags can make it longer than `limit`.
 */
function closeTruncatedHead(text: string, limit: number): string {
  const keep = Math.max(0, limit);
  const cut = text.slice(0, keep);
  const withoutTag = trimPartialTag(cut);
  const head = trimPartialEntity(withoutTag);
  return closeUnclosedTags(`${head}${TRUNCATED_SUFFIX}`);
}

/**
 * Removes a partially-cut HTML tag from the end of a truncated string.
 *
 * @param text - The truncated string that may end mid-tag.
 * @returns String with any partial opening tag removed.
 */
export function trimPartialTag(text: string): string {
  const lastOpen = text.lastIndexOf('<');
  const lastClose = text.lastIndexOf('>');
  return lastOpen > lastClose ? text.slice(0, lastOpen) : text;
}

/**
 * Removes a partially-cut HTML entity from the end of a truncated string.
 *
 * @param text - The truncated string that may end mid-entity.
 * @returns String with any partial entity removed.
 */
function trimPartialEntity(text: string): string {
  return text.replace(PARTIAL_ENTITY_END, '');
}

/**
 * Moves the start of a kept tail out of the HTML entity it would cut.
 *
 * @param text - Escaped HTML text whose tail is kept.
 * @param start - Index the kept tail would start at.
 * @returns `start`, or the index just after the entity the cut lands in.
 */
export function entitySafeStart(text: string, start: number): number {
  const from = Math.max(0, start - ENTITY_PART_LENGTH);
  const before = text.slice(from, start);
  if (!PARTIAL_ENTITY_END.test(before)) return start;
  const after = text.slice(start, start + ENTITY_PART_LENGTH);
  const rest = ENTITY_REST.exec(after);
  return rest ? start + rest[0].length : start;
}

/**
 * Appends closing tags for any HTML tags left open in the string.
 *
 * @param text - The potentially truncated HTML string to fix.
 * @returns String with all unclosed HTML tags properly closed.
 */
export function closeUnclosedTags(text: string): string {
  const openTags: string[] = [];
  const tagRegex = /<(\/?)(\w+)\b[^>]*>/g;
  for (const match of text.matchAll(tagRegex)) {
    if (match[1] === '/') {
      if (openTags.length > 0) openTags.pop();
    } else {
      openTags.push(match[2]);
    }
  }
  return text + [...openTags].reverse().map((tag) => `</${tag}>`).join('');
}

/**
 * Returns true when the text contains 4-8 digit characters (typical OTP length).
 *
 * @param text - The Telegram reply text to test.
 * @returns True if the text looks like an OTP code.
 */
export function looksLikeOtp(text: string): boolean {
  const digits = text.replaceAll(/\D/g, '');
  return digits.length >= OTP_MIN_DIGITS && digits.length <= OTP_MAX_DIGITS;
}

/**
 * Validates a bot command and description against Telegram Bot API limits.
 *
 * @param command - The command (1-32 lowercase alphanumeric/underscore characters).
 * @param description - The command description (1-256 characters).
 * @returns True if both fields meet Telegram's requirements.
 */
export function isValidBotCommand(command: string, description: string): boolean {
  return COMMAND_PATTERN.test(command)
    && description.length >= 1
    && description.length <= MAX_DESCRIPTION_LENGTH;
}

/**
 * Builds inline-keyboard rows for the /scan bank picker.
 *
 * Layout: a leading "All banks" row followed by rows of up to two bank buttons.
 *
 * @param banks - Bank names to render as buttons.
 * @returns Keyboard rows ready for Telegram's reply_markup.
 */
export function buildScanKeyboard(banks: string[]): InlineKeyboard {
  const allRow = [{ text: '🏦 All banks', callback_data: 'scan_all' }];
  const bankRows: InlineKeyboard = [];
  for (let idx = 0; idx < banks.length; idx += 2) {
    const slice = banks.slice(idx, idx + 2);
    const row = slice.map(bankName => ({ text: bankName, callback_data: `scan:${bankName}` }));
    bankRows.push(row);
  }
  return [allRow, ...bankRows];
}
