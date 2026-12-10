/**
 * Index — public entry point for the Ocr/ receipt-parsing sub-cluster.
 * Orchestrates DateExtractor, AmountExtractor, MerchantExtractor, and MemoExtractor
 * to produce an `IReceiptData` from raw OCR text.
 *
 * PII note: the debug log says only which fields were found. Their values and
 * the raw OCR text are never logged, so no receipt content reaches the logs.
 */

import { getLogger } from '../../../Logger/Index.js';
import type { IReceiptData, Procedure } from '../../../Types/Index.js';
import { fail, succeed } from '../../../Types/Index.js';
import extractAmount from './AmountExtractor.js';
import extractDate from './DateExtractor.js';
import buildMemo from './MemoExtractor.js';
import extractMerchant from './MerchantExtractor.js';
import { ALL_INVISIBLE_CHARS } from './Patterns.js';

/** The receipt fields the debug log reports as found or missing, never by value. */
const REPORTED_FIELDS = ['date', 'amount', 'merchant'] as const;

/**
 * Parses raw OCR text to extract receipt transaction fields.
 * Strips bidirectional control characters, splits into lines, then runs
 * each field extractor. Returns `fail` when no text lines are present.
 * @param text - Raw OCR text from a receipt image.
 * @returns `Procedure` resolved with extracted `IReceiptData` fields, or failed when empty.
 */
export default function parseReceipt(text: string): Procedure<IReceiptData> {
  const cleaned = text.replaceAll(ALL_INVISIBLE_CHARS, '');
  const lines = cleaned.split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length === 0) return fail('No text lines to parse');
  const fields = extractAllFields(cleaned, lines);
  logParsed(fields);
  return succeed(fields);
}

/**
 * Builds an `IReceiptData` by running every extractor against the input.
 * Fields that return `false` are omitted, preserving the optional-field contract.
 * @param cleaned - Whole-text OCR output with invisible chars stripped.
 * @param lines - Same text split into trimmed, non-empty lines.
 * @returns `IReceiptData` with `memo` always present; other fields optional.
 */
function extractAllFields(cleaned: string, lines: string[]): IReceiptData {
  const data: IReceiptData = { memo: buildMemo(lines) };
  const date = extractDate(cleaned);
  const amount = extractAmount(cleaned);
  const merchant = extractMerchant(lines);
  if (date !== false) data.date = date;
  if (amount !== false) data.amount = amount;
  if (merchant !== false) data.merchant = merchant;
  return data;
}

/**
 * Says which receipt fields the parser found, without their values.
 * @param fields - The `IReceiptData` returned by `extractAllFields`.
 * @returns Text such as `date=found, amount=missing, merchant=found`.
 */
function describeFound(fields: IReceiptData): string {
  const parts = REPORTED_FIELDS.map(key => {
    const state = fields[key] === undefined ? 'missing' : 'found';
    return `${key}=${state}`;
  });
  return parts.join(', ');
}

/**
 * Logs, at debug level, which receipt fields the parser found. The values are
 * never logged, because they describe the purchase; nor is the raw OCR text.
 * @param fields - The `IReceiptData` returned by `extractAllFields`.
 * @returns `true` always (non-void per project architecture rule).
 */
function logParsed(fields: IReceiptData): boolean {
  const found = describeFound(fields);
  getLogger().debug(`Receipt parsed: ${found}`);
  return true;
}
