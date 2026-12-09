/**
 * Shared helpers for the webhook formatter cluster.
 * The Slack and Discord summary formatters render bank lines identically,
 * so the bank-line helper lives here to avoid duplication.
 */
import type { IBankMetrics } from '../../MetricsService.js';

/** Escapes untrusted text for one webhook format so it shows as written. */
export type FieldEscaper = (text: string) => string;

/**
 * Formats a single bank result as a Slack/Discord-style text line.
 * @param b - The IBankMetrics to format.
 * @param escapeField - Escapes the bank's name and error for the target format.
 * @returns Text line with status icon, name, transaction count, and optional error.
 */
export default function bankLine(b: IBankMetrics, escapeField: FieldEscaper): string {
  const icon = b.status === 'success' ? '✅' : '❌';
  const name = escapeField(b.bankName);
  const dur = b.duration === undefined ? '' : `${(b.duration / 1000).toFixed(1)}s`;
  const errSuffix = b.error ? ` — ${escapeField(b.error)}` : '';
  return `${icon} ${name}: ${String(b.transactionsImported)} txns ${dur}${errSuffix}`;
}
