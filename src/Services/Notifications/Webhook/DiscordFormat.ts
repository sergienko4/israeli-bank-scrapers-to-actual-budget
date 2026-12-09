/**
 * Discord webhook payload formatters.
 * Renders summary, error, and message events as Discord `content` payloads.
 * Untrusted text is escaped, and no payload may ping anyone.
 */
import type { IImportSummary } from '../../MetricsService.js';
import telegramHtmlToText from '../TelegramHtmlToText.js';
import bankLine from './Shared.js';

/** Discord markdown, mention, and masked-link characters. */
const DISCORD_MARKUP = /[\\*_~`|<>[\]()]/g;
/** Lets a webhook message ping no user, role, `@everyone`, or `@here`. */
const NO_MENTIONS: { readonly parse: readonly string[] } = { parse: [] };

/**
 * Backslash-escapes Discord markup so untrusted text shows as written.
 * @param text - The untrusted text.
 * @returns The text with each markup character escaped.
 */
function escapeDiscord(text: string): string {
  return text.replaceAll(DISCORD_MARKUP, String.raw`\$&`);
}

/**
 * Builds a Discord payload that pings no one.
 * @param content - The message content.
 * @returns JSON string with Discord `content` and `allowed_mentions` fields.
 */
function discordPayload(content: string): string {
  return JSON.stringify({ content, allowed_mentions: NO_MENTIONS });
}

/**
 * Formats the import summary as a Discord-style content payload.
 * @param summary - The IImportSummary to format.
 * @returns JSON string with a Discord `content` field.
 */
export function discordSummary(summary: IImportSummary): string {
  const icon = summary.failedBanks === 0 ? '✅' : '⚠️';
  const dur = (summary.totalDuration / 1000).toFixed(1);
  const banks = summary.banks.map((b) => bankLine(b, escapeDiscord)).join('\n');
  const header = `${icon} **Import Summary**\n` +
    `${String(summary.successfulBanks)}/${String(summary.totalBanks)} banks | ` +
    `${String(summary.totalTransactions)} txns | ${dur}s`;
  const content = `${header}\n${banks}`;
  return discordPayload(content);
}

/**
 * Formats an error message as a Discord-style content payload.
 * @param error - The error message to include.
 * @returns JSON string with a Discord `content` field.
 */
export function discordError(error: string): string {
  return discordPayload(`🚨 **Import Failed**\n${escapeDiscord(error)}`);
}

/**
 * Formats a Telegram HTML message as a Discord-style content payload that
 * shows what Telegram shows.
 * @param text - The message in Telegram HTML.
 * @returns JSON string with a Discord `content` field.
 */
export function discordMessage(text: string): string {
  const shown = telegramHtmlToText(text);
  const content = escapeDiscord(shown);
  return discordPayload(content);
}
