/**
 * Slack webhook payload formatters.
 * Renders summary, error, and message events as Slack `text` payloads.
 * Untrusted text is escaped so it never forms a mention, ping, or link.
 */
import type { IImportSummary } from '../../MetricsService.js';
import telegramHtmlToText from '../TelegramHtmlToText.js';
import bankLine from './Shared.js';

/** Slack's control characters, each with the entity that shows it as written. */
const SLACK_ENTITIES = new Map([['&', '&amp;'], ['<', '&lt;'], ['>', '&gt;']]);

/**
 * Escapes Slack's control characters so untrusted text shows as written.
 * @param text - The untrusted text.
 * @returns The text with `&`, `<`, and `>` as entities.
 */
function escapeSlack(text: string): string {
  return text.replaceAll(/[&<>]/g, (char) => SLACK_ENTITIES.get(char) ?? char);
}

/**
 * Formats the import summary as a Slack-style text payload.
 * @param summary - The ImportSummary to format.
 * @returns JSON string with a Slack `text` field.
 */
export function slackSummary(summary: IImportSummary): string {
  const icon = summary.failedBanks === 0 ? '✅' : '⚠️';
  const dur = (summary.totalDuration / 1000).toFixed(1);
  const banks = summary.banks.map((b) => bankLine(b, escapeSlack)).join('\n');
  const header = `${icon} *Import Summary*\n` +
    `${String(summary.successfulBanks)}/${String(summary.totalBanks)} banks | ` +
    `${String(summary.totalTransactions)} txns | ${dur}s`;
  const text = `${header}\n${banks}`;
  return JSON.stringify({ text });
}

/**
 * Formats an error message as a Slack-style text payload.
 * @param error - The error message to include.
 * @returns JSON string with a Slack `text` field.
 */
export function slackError(error: string): string {
  return JSON.stringify({ text: `🚨 *Import Failed*\n${escapeSlack(error)}` });
}

/**
 * Formats a Telegram HTML message as a Slack-style text payload that shows
 * what Telegram shows.
 * @param text - The message in Telegram HTML.
 * @returns JSON string with a Slack `text` field.
 */
export function slackMessage(text: string): string {
  const shown = telegramHtmlToText(text);
  return JSON.stringify({ text: escapeSlack(shown) });
}
