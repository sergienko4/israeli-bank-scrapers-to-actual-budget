/**
 * Tests for the extracted OcrParsing module. The bulk of behavioral
 * coverage lives in `tests/services/ReceiptOcrService.test.ts` (which
 * exercises the same logic via the back-compat shim) — these tests
 * lock the direct module export as a stable public seam.
 */

import { afterEach, describe, it, expect, vi } from 'vitest';

import { getLogger } from '../../../src/Logger/Index.js';
import parseReceipt from '../../../src/Services/Receipt/OcrParsing.js';

describe('OcrParsing — parseReceipt module export', () => {
  it('extracts date / amount / merchant from a minimal Israeli receipt', () => {
    const text = 'סופר-פארם\n22/03/2026\nסה"כ ₪125.50';
    const result = parseReceipt(text);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.date).toBe('2026-03-22');
    expect(result.data.amount).toBe(125.5);
    expect(result.data.merchant).toBe('סופר-פארם');
  });

  it('returns failure for empty input', () => {
    const result = parseReceipt('');
    expect(result.success).toBe(false);
  });

  it('prefers לתשלום over סה"כ when both present', () => {
    const text = 'Store\nסה"כ 100.00\nלתשלום 200.00';
    const result = parseReceipt(text);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.amount).toBe(200);
  });

  it('strips invisible RTL marks from output', () => {
    const text = '\u200FStore\u200F\n22/03/2026\n₪50';
    const result = parseReceipt(text);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.merchant).toBe('Store');
  });
});

describe('OcrParsing — debug log', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * Parses a receipt and returns every debug message logged meanwhile.
   * @param text - Raw OCR text to parse.
   * @returns The debug messages, in the order they were logged.
   */
  function debugMessages(text: string): string[] {
    const debug = vi.spyOn(getLogger(), 'debug').mockImplementation(() => {});
    parseReceipt(text);
    return debug.mock.calls.map(([message]) => message);
  }

  it('says which fields were found without logging their values', () => {
    const messages = debugMessages('סופר-פארם\n22/03/2026\nסה"כ ₪125.50');
    expect(messages).toContain('Receipt parsed: date=found, amount=found, merchant=found');
    const logged = messages.join('\n');
    for (const value of ['סופר-פארם', '2026-03-22', '22/03/2026', '125.5']) {
      expect(logged).not.toContain(value);
    }
  });

  it('reports a field the parser did not find as missing', () => {
    const messages = debugMessages('סופר-פארם');
    expect(messages).toContain('Receipt parsed: date=missing, amount=missing, merchant=found');
  });
});
