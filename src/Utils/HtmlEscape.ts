/**
 * Escaping for Telegram's HTML parse mode.
 */
import logger from './UtilLogger.js';

/**
 * Escapes HTML special characters so Telegram shows the text instead of parsing it.
 * @param text - Raw text that may contain &, <, or > characters.
 * @returns HTML-safe string.
 */
export default function escapeHtml(text: string): string {
  logger.debug('escapeHtml');
  // Safe: Telegram HTML mode supports only <b>,<i>,<a>,<code> — no JS execution.
  // This escapes &, <, > to prevent markup injection in bot messages, not web XSS.
  return text // nosemgrep
    .replaceAll('&', '&amp;') // nosemgrep
    .replaceAll('<', '&lt;') // nosemgrep
    .replaceAll('>', '&gt;'); // nosemgrep
}
