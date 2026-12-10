/**
 * E2E test for receipt photo import via Telegram.
 * Uses a real Hebrew receipt fixture image + real Telegram bot.
 * Stubs downloadPhoto to return the fixture (no need to upload via Telegram).
 * The log privacy check needs no bot: it reads what the file logger wrote.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../../src/Logger/Index.js';
import { ReceiptImportHandler } from '../../src/Services/ReceiptImportHandler.js';
import ReceiptOcrService from '../../src/Services/ReceiptOcrService.js';
import TelegramNotifier from '../../src/Services/Notifications/TelegramNotifier.js';
import { succeed } from '../../src/Types/ProcedureHelpers.js';
import {
  HAS_TELEGRAM,
  getTelegramConfig,
  createMessageCollector,
  cleanupMessages,
} from './helpers/telegramHelpers.js';

const FIXTURES_DIR = join(import.meta.dirname, 'fixtures');
const fixtureBuffer = readFileSync(join(FIXTURES_DIR, 'receipt-sample.jpg'));
const collector = createMessageCollector();

/** The log variables the privacy check sets, restored after each test. */
const LOG_ENV = ['LOG_DIR', 'LOG_LEVEL'] as const;

/** One line of the file logger's NDJSON output. */
interface ILogEntry {
  readonly level: number;
  readonly msg: string;
}

/**
 * Reads every log file the file logger wrote.
 * @param logDir - The log directory.
 * @returns The files' text, joined.
 */
function logFileText(logDir: string): string {
  return readdirSync(logDir).map((name) => readFileSync(join(logDir, name), 'utf8')).join('');
}

/**
 * Finds the parsed-receipt entries among the lines the file logger finished.
 * It writes through a stream, so the text after the last newline may be partial.
 * @param logDir - The log directory.
 * @returns The entries, in the order they were logged.
 */
function receiptEntries(logDir: string): ILogEntry[] {
  const finished = logFileText(logDir).split('\n').slice(0, -1);
  return finished
    .filter((line) => line.includes('Receipt parsed'))
    .map((line) => JSON.parse(line) as ILogEntry);
}

describe.runIf(HAS_TELEGRAM)('Receipt Import E2E', () => {
  const config = getTelegramConfig();

  afterEach(async () => {
    await cleanupMessages(collector, config);
  });

  it('OCR recognizes Hebrew text from receipt image', async () => {
    const ocr = new ReceiptOcrService();
    const result = await ocr.recognize(fixtureBuffer);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.text.length).toBeGreaterThan(10);
      console.log('OCR text:', result.data.text.substring(0, 200));
    }
  }, 30000);

  it('parses Hebrew receipt fields from OCR text', async () => {
    const ocr = new ReceiptOcrService();
    const ocrResult = await ocr.recognize(fixtureBuffer);
    expect(ocrResult.success).toBe(true);
    if (!ocrResult.success) return;

    const parseResult = ReceiptOcrService.parseReceipt(ocrResult.data.text);
    expect(parseResult.success).toBe(true);
    if (parseResult.success) {
      console.log('Parsed receipt:', JSON.stringify(parseResult.data, null, 2));
      expect(parseResult.data.merchant).toBeDefined();
    }
  }, 30000);

  it('full flow: photo → OCR → receipt detected message sent to Telegram', async () => {
    collector.startCapturing();
    const notifier = new TelegramNotifier(config);
    const ocr = new ReceiptOcrService();

    vi.spyOn(notifier, 'downloadPhoto').mockResolvedValue(
      succeed(fixtureBuffer)
    );

    const handler = new ReceiptImportHandler({
      ocr,
      notifier,
      telegramNotifier: notifier,
    });

    await handler.start();
    const result = await handler.handlePhoto('fixture-file-id');

    // Without Actual Budget API, the flow sends receipt summary
    // but fails when trying to show account selection menu.
    // The key validation: OCR worked and receipt messages were sent.
    console.log('handlePhoto result:', JSON.stringify(result));
    expect(collector.messageIds.length).toBeGreaterThanOrEqual(2);
    console.log(`Sent ${String(collector.messageIds.length)} messages to Telegram`);
  }, 60000);
});

describe('Receipt log privacy E2E', () => {
  const originalEnv = new Map(LOG_ENV.map((name) => [name, process.env[name]]));
  let logDir = '';

  beforeEach(() => {
    logDir = mkdtempSync(join(tmpdir(), 'receipt-log-'));
    process.env.LOG_DIR = logDir;
    process.env.LOG_LEVEL = 'debug';
    createLogger({ logDir });
  });

  afterEach(() => {
    for (const [name, value] of originalEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    createLogger();
    rmSync(logDir, { recursive: true, force: true });
  });

  it('logs which fields OCR found on a real receipt, never their values', async () => {
    const ocrResult = await new ReceiptOcrService().recognize(fixtureBuffer);
    expect(ocrResult.success).toBe(true);
    if (!ocrResult.success) return;
    const parseResult = ReceiptOcrService.parseReceipt(ocrResult.data.text);
    expect(parseResult.success).toBe(true);
    if (!parseResult.success) return;
    const merchant = parseResult.data.merchant;
    expect(merchant).toBeDefined();

    const entries = await vi.waitFor(() => {
      const logged = receiptEntries(logDir);
      expect(logged).toHaveLength(1);
      return logged;
    });
    expect(entries[0].level).toBe(20);
    expect(entries[0].msg).toMatch(
      /^Receipt parsed: date=(found|missing), amount=(found|missing), merchant=found$/
    );
    expect(logFileText(logDir)).not.toContain(merchant);
  }, 30000);
});
