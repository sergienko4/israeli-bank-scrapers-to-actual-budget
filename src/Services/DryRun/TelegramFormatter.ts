import { escapeHtml } from '../../Utils/Index.js';
import { formatDateRange } from './PreviewBuilder.js';
import { formatAmount, formatBalance } from './TextFormatter.js';
import type { IAccountPreview } from './Types.js';

const TELEGRAM_TITLE = '🔍 <b>Dry Run Preview</b> — no changes made';
const DESCRIPTION_WIDTH = 28;
type AccountSample = IAccountPreview['samples'][number];
/** Formats previews for Telegram.
 * @param accounts previews.
 * @param summary total line.
 * @returns text. */
export function formatTelegram(accounts: IAccountPreview[], summary: string): string {
  const accountLines = accounts.flatMap(account => accountTelegramLines(account));
  return [TELEGRAM_TITLE, '', ...accountLines, summary].join('\n');
}
/** Formats one account for Telegram, escaping every bank-supplied field.
 * @param account preview.
 * @returns account lines. */
export function accountTelegramLines(account: IAccountPreview): string[] {
  const samples = account.samples.map(sample => sampleTelegramLine(sample, account.currency));
  return [accountTitleLine(account), accountTotalsLine(account), ...samples, ''];
}
/** Builds the account title line.
 * @param account preview.
 * @returns line. */
function accountTitleLine(account: IAccountPreview): string {
  const bankName = escapeHtml(account.bankName);
  return `💳 <b>${bankName}</b> · ${escapeHtml(account.accountNumber)}`;
}
/** Builds the balance, count and date-range line.
 * @param account preview.
 * @returns line. */
function accountTotalsLine(account: IAccountPreview): string {
  const balance = formatBalance(account.balance, account.currency);
  const count = String(account.transactionCount);
  const range = formatDateRange(account);
  return `Balance: ${escapeHtml(balance)} · ${count} txns (${escapeHtml(range)})`;
}
/** Formats one sample, cutting and padding the description before escaping it.
 * @param sample sample.
 * @param currency currency code.
 * @returns line. */
function sampleTelegramLine(sample: AccountSample, currency: string): string {
  const description = sample.description.slice(0, DESCRIPTION_WIDTH).padEnd(DESCRIPTION_WIDTH);
  const amount = formatAmount(sample.amount, currency);
  return `    ${escapeHtml(sample.date)}  ${escapeHtml(description)}  ${escapeHtml(amount)}`;
}
