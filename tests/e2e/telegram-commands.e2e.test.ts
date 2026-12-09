import { describe, it, expect, afterEach, vi } from 'vitest';
import TelegramNotifier from '../../src/Services/Notifications/TelegramNotifier.js';
import { TelegramCommandHandler } from '../../src/Services/TelegramCommandHandler.js';
import TelegramPoller from '../../src/Services/TelegramPoller.js';
import { ReceiptImportHandler } from '../../src/Services/ReceiptImportHandler.js';
import type { IReceiptActualApi } from '../../src/Services/ReceiptImportHandler.js';
import ReceiptOcrService from '../../src/Services/ReceiptOcrService.js';
import { ImportMediator } from '../../src/Services/ImportMediator.js';
import { AuditLogService } from '../../src/Services/AuditLogService.js';
import type { ITelegramUpdate } from '../../src/Types/Index.js';
import { fail, succeed } from '../../src/Types/Index.js';
import createNodeFileSystem from '../../src/Storage/NodeFileSystem.js';
import { createLogger } from '../../src/Logger/Index.js';
import { createTestSummary } from './helpers/testData.js';
import {
  HAS_TELEGRAM, getTelegramConfig,
  createMessageCollector, cleanupMessages,
} from './helpers/telegramHelpers.js';
import { join } from 'path';
import { tmpdir } from 'os';
import { existsSync, readFileSync, unlinkSync } from 'fs';

/**
 * Creates a real ImportMediator for E2E tests with a no-op spawn.
 * @returns ImportMediator that resolves immediately with exit code 0.
 */
function createE2eMediator(): ImportMediator {
  return new ImportMediator({
    spawnImport: async () => 0,
    getBankNames: () => ['discount', 'visaCal', 'oneZero'],
    notifier: null,
  });
}

/**
 * Creates an ImportMediator whose per-bank child process fails for one bank.
 *
 * Mirrors production, where each bank gets its own child process; the failing
 * bank is selected by the `IMPORT_BANKS` env var the mediator passes down.
 * @param failing - Bank name whose spawned import exits non-zero.
 * @returns ImportMediator over three banks with exactly one deterministic failure.
 */
function createPartialFailureMediator(failing: string): ImportMediator {
  return new ImportMediator({
    spawnImport: async (env) => (env.IMPORT_BANKS === failing ? 1 : 0),
    getBankNames: () => ['discount', 'visaCal', 'oneZero'],
    notifier: null,
  });
}

const SKIP_NOTICE = '⚠️ That request could not be completed. Send it again if you still need it.';
const SENDER_ID = 424_242;
const RECEIPT_FIXTURE = join(import.meta.dirname, 'fixtures', 'receipt-sample.jpg');

/**
 * A stand-in Actual Budget with one account and no payee history, so a
 * scanned receipt goes straight to the account menu.
 * @returns The receipt flow's view of Actual Budget.
 */
function createE2eReceiptApi(): IReceiptActualApi {
  return {
    getAccounts: () => Promise.resolve([{ id: 'e2e-account', name: 'E2E Checking' }]),
    getCategories: () => Promise.resolve([{ id: 'e2e-category', name: 'E2E Groceries' }]),
    importTransactions: () => Promise.resolve(undefined),
    q: () => ({ filter: () => ({ select: () => ({ orderBy: () => 'e2e-query' }) }) }),
    aqlQuery: () => Promise.resolve({ data: [] }),
  };
}

/**
 * A long poll with nothing queued: answers with no updates after 30 s, or
 * rejects as aborted when the poller stops.
 * @param signal - The abort signal the poller sent.
 * @returns The pending poll response.
 */
function heldPoll(signal?: AbortSignal | null): Promise<Response> {
  return new Promise((resolve, reject) => {
    const abort = (): void => { reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); };
    if (signal?.aborted) { abort(); return; }
    const timer = setTimeout(() => { resolve(Response.json({ ok: true, result: [] })); }, 30_000);
    signal?.addEventListener('abort', () => { clearTimeout(timer); abort(); }, { once: true });
  });
}

/**
 * Serves getUpdates from a fixed queue with Telegram's offset rule (every
 * queued update at or past the offset comes back) and passes every other Bot
 * API call through to the real Telegram.
 * @param queued - The updates waiting for the bot, oldest first.
 * @returns The getUpdates offsets the poller asked for, in order, and a
 *   restore function that puts back the fetch this replaced.
 */
function serveUpdates(queued: readonly ITelegramUpdate[]): { offsets: number[]; restore: () => void } {
  const offsets: number[] = [];
  const passThrough = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (!url.includes('/getUpdates')) return await passThrough(input, init);
    const offset = Number(new URL(url).searchParams.get('offset'));
    if (offset === -1) return Response.json({ ok: true, result: [] });
    offsets.push(offset);
    const pending = queued.filter((update) => update.update_id >= offset);
    if (pending.length > 0) return Response.json({ ok: true, result: pending });
    return await heldPoll(init?.signal);
  };
  return { offsets, restore: () => { globalThis.fetch = passThrough; } };
}

const collector = createMessageCollector();
const auditFile = join(tmpdir(), `e2e-cmd-audit-${Date.now()}.json`);

describe.runIf(HAS_TELEGRAM)('Telegram Commands E2E', () => {
  const config = HAS_TELEGRAM ? getTelegramConfig() : { botToken: '', chatId: '' };
  let handler: TelegramCommandHandler;
  let auditLog: AuditLogService;

  afterEach(async () => { await cleanupMessages(collector, config); });

  it('delivers /help response to real Telegram', async () => {
    collector.startCapturing();
    const notifier = new TelegramNotifier(config);
    handler = new TelegramCommandHandler({ mediator: createE2eMediator(), notifier });

    await handler.handle('/help');
    expect(collector.messageIds.length).toBeGreaterThan(0);
  });

  it('delivers /status response with audit history', async () => {
    collector.startCapturing();
    const notifier = new TelegramNotifier(config);
    auditLog = new AuditLogService(createNodeFileSystem(), auditFile, 10);
    auditLog.record(createTestSummary());

    handler = new TelegramCommandHandler({
      mediator: createE2eMediator(), notifier, auditLog,
    });

    await handler.handle('/status');
    expect(collector.messageIds.length).toBeGreaterThan(0);

    if (existsSync(auditFile)) unlinkSync(auditFile);
  });

  it('delivers /scan starting message to real Telegram', async () => {
    collector.startCapturing();
    const notifier = new TelegramNotifier(config);
    const mediator = createE2eMediator();
    handler = new TelegramCommandHandler({ mediator, notifier });

    await handler.handle('/scan');
    // mediator requested the import
    expect(mediator.getLastRunTime()).not.toBeNull();
    expect(collector.messageIds.length).toBeGreaterThan(0);
  });

  it('reports a single failed bank as partial, not a total failure', async () => {
    collector.startCapturing();
    const notifier = new TelegramNotifier(config);
    handler = new TelegramCommandHandler({
      mediator: createPartialFailureMediator('oneZero'), notifier,
    });

    await handler.handle('/scan');

    const failureMsg = collector.sentTexts.find(t => t.includes('banks OK'));
    expect(failureMsg).toContain('2/3 banks OK, 1 failed');
    expect(failureMsg).toContain('oneZero');
    expect(failureMsg).not.toContain('Import failed');
  });

  it('delivers /logs response to real Telegram', async () => {
    createLogger({ format: 'words', maxBufferSize: 50 });
    collector.startCapturing();
    const notifier = new TelegramNotifier(config);
    handler = new TelegramCommandHandler({ mediator: createE2eMediator(), notifier });

    await handler.handle('/logs');
    expect(collector.messageIds.length).toBeGreaterThan(0);
  });

  it('delivers /watch response to real Telegram', async () => {
    collector.startCapturing();
    const notifier = new TelegramNotifier(config);
    handler = new TelegramCommandHandler({ mediator: createE2eMediator(), notifier });

    await handler.handle('/watch');
    expect(collector.messageIds.length).toBeGreaterThan(0);
  });

  // ─── Callback-based scan commands (inline keyboard buttons) ───

  it('scan_all callback runs import (bypasses menu)', async () => {
    collector.startCapturing();
    const notifier = new TelegramNotifier(config);
    const banks = ['discount', 'visaCal', 'oneZero'];
    const mediator = createE2eMediator();

    handler = new TelegramCommandHandler({
      mediator,
      notifier,
      getBankNames: () => banks,
      sendScanMenu: (b) => notifier.sendScanMenu(b),
    });

    await handler.handle('scan_all');
    expect(mediator.getLastRunTime()).not.toBeNull();
    expect(collector.messageIds.length).toBeGreaterThan(0);
  });

  it('scan:bankName callback runs import for that bank', async () => {
    collector.startCapturing();
    const notifier = new TelegramNotifier(config);
    const mediator = createE2eMediator();

    handler = new TelegramCommandHandler({
      mediator,
      notifier,
      getBankNames: () => ['discount', 'visaCal'],
    });

    await handler.handle('scan:discount');
    expect(mediator.getLastRunTime()).not.toBeNull();
    expect(collector.messageIds.length).toBeGreaterThan(0);
  });

  it('delivers /check_config with budget-found report to Telegram', async () => {
    collector.startCapturing();
    const notifier = new TelegramNotifier(config);
    handler = new TelegramCommandHandler({
      mediator: createE2eMediator(),
      notifier,
      runValidate: async () => [
        '[PASS] Actual server reachable (200)',
        '[PASS] Budget 12345678… found on server',
        'All checks passed ✓',
      ].join('\n'),
    });

    await handler.handle('/check_config');
    expect(collector.messageIds.length).toBeGreaterThan(0);
  });

  it('delivers /check_config with budget-not-found report to Telegram', async () => {
    collector.startCapturing();
    const notifier = new TelegramNotifier(config);
    handler = new TelegramCommandHandler({
      mediator: createE2eMediator(),
      notifier,
      runValidate: async () => [
        '[PASS] Actual server reachable (200)',
        '[FAIL] Budget "bad-uuid" not found — check syncId in Settings → Advanced',
        'Result: 1 error',
      ].join('\n'),
    });

    await handler.handle('/check_config');
    expect(collector.messageIds.length).toBeGreaterThan(0);
  });

  it('delivers a /check_config report with HTML-like text as written', async () => {
    collector.startCapturing();
    const notifier = new TelegramNotifier(config);
    handler = new TelegramCommandHandler({
      mediator: createE2eMediator(),
      notifier,
      runValidate: async () => '[FAIL] Expected <string> & got <number>',
    });

    await handler.handle('/check_config');

    const report = collector.sentTexts.find((text) => text.startsWith('<pre>'));
    expect(report).toContain('Expected &lt;string&gt; &amp; got &lt;number&gt;');
    expect(collector.messageIds).toHaveLength(collector.sentTexts.length);
  });

  it('delivers /retry "no failed banks" to Telegram', async () => {
    collector.startCapturing();
    const notifier = new TelegramNotifier(config);
    handler = new TelegramCommandHandler({ mediator: createE2eMediator(), notifier });

    await handler.handle('/retry');
    expect(collector.messageIds.length).toBeGreaterThan(0);
  });

  it('delivers /retry with failed banks message to Telegram', async () => {
    collector.startCapturing();
    const notifier = new TelegramNotifier(config);
    auditLog = new AuditLogService(createNodeFileSystem(), auditFile, 10);
    auditLog.record(createTestSummary({
      banks: [
        { bankName: 'discount', startTime: 0, status: 'failure', error: 'INVALID_PASSWORD', transactionsImported: 0, transactionsSkipped: 0, accounts: [] },
      ],
    }));

    handler = new TelegramCommandHandler({
      mediator: createE2eMediator(), notifier, auditLog,
    });

    await handler.handle('/retry');
    expect(collector.messageIds.length).toBeGreaterThan(0);

    if (existsSync(auditFile)) unlinkSync(auditFile);
  });

  it('/scan with menu shows inline keyboard (no import)', async () => {
    collector.startCapturing();
    const notifier = new TelegramNotifier(config);
    const mediator = createE2eMediator();
    const banks = ['discount', 'visaCal', 'amex'];

    handler = new TelegramCommandHandler({
      mediator,
      notifier,
      getBankNames: () => banks,
      sendScanMenu: (b) => notifier.sendScanMenu(b),
    });

    await handler.handle('/scan');
    // Menu shown, no import triggered — mediator should have no last run
    expect(mediator.getLastRunTime()).toBeNull();
    expect(collector.messageIds.length).toBeGreaterThan(0);
  });

  it('skips a stale receipt button after its third failure, then answers /help once', async () => {
    collector.startCapturing();
    const notifier = new TelegramNotifier(config);
    const receiptHandler = new ReceiptImportHandler({
      ocr: new ReceiptOcrService(), notifier, telegramNotifier: notifier,
    });
    handler = new TelegramCommandHandler({ mediator: createE2eMediator(), notifier, receiptHandler });
    const chat = { id: Number(config.chatId) };
    const from = { id: SENDER_ID, is_bot: false };
    const now = Math.floor(Date.now() / 1000);
    // A Confirm press that outlived its receipt fails every time; /help waits behind it.
    const { offsets, restore } = serveUpdates([
      {
        update_id: 101,
        callback_query: {
          id: 'stale-confirm', from, data: 'receipt_confirm', message: { chat, date: now - 600 },
        },
      },
      { update_id: 102, message: { chat, from, text: '/help', date: now + 5 } },
    ]);
    const poller = new TelegramPoller(
      { botToken: config.botToken, chatId: config.chatId, readAllowedUserIds: () => [SENDER_ID] },
      (text) => handler.handle(text),
    );

    const run = poller.start();
    try {
      await vi.waitFor(() => { expect(offsets).toContain(103); }, { timeout: 45_000, interval: 250 });
    } finally {
      poller.stop();
      await run.finally(restore);
    }

    expect(offsets).toEqual([0, 0, 0, 103]);
    expect(collector.sentTexts.filter((text) => text === SKIP_NOTICE)).toHaveLength(1);
    expect(collector.sentTexts.filter((text) => text.includes('Available Commands'))).toHaveLength(1);
    expect(collector.messageIds).toHaveLength(2);
  }, 60_000);

  it.each([
    {
      failure: 'its first download fails',
      failFirstTry: (notifier: TelegramNotifier): void => {
        vi.spyOn(notifier, 'downloadPhoto').mockResolvedValueOnce(fail('Photo download failed: 502'));
      },
      receiptsShown: 1,
    },
    {
      failure: 'its menu fails to send',
      failFirstTry: (notifier: TelegramNotifier): void => {
        vi.spyOn(notifier, 'sendInlineMenu').mockResolvedValueOnce(fail('sendInlineMenu error: 502'));
      },
      // The receipt is shown before its menu, so the retry shows it again.
      receiptsShown: 2,
    },
  ])('downloads a receipt photo again when $failure, without restarting the import', async ({ failFirstTry, receiptsShown }) => {
    collector.startCapturing();
    const notifier = new TelegramNotifier(config);
    const download = vi.spyOn(notifier, 'downloadPhoto')
      .mockResolvedValue(succeed(readFileSync(RECEIPT_FIXTURE)));
    failFirstTry(notifier);
    const receiptHandler = new ReceiptImportHandler({
      ocr: new ReceiptOcrService(), notifier, telegramNotifier: notifier, api: createE2eReceiptApi(),
    });
    handler = new TelegramCommandHandler({ mediator: createE2eMediator(), notifier, receiptHandler });
    const chat = { id: Number(config.chatId) };
    const from = { id: SENDER_ID, is_bot: false };
    const date = Math.floor(Date.now() / 1000) + 5;
    const photo = [{ file_id: 'e2e-receipt', file_unique_id: 'e2e-receipt', width: 800, height: 1200 }];
    // The command and its photo arrive in one batch, as when sent back to back.
    const { offsets, restore } = serveUpdates([
      { update_id: 201, message: { chat, from, date, text: '/import_receipt' } },
      { update_id: 202, message: { chat, from, date, photo } },
    ]);
    const poller = new TelegramPoller(
      { botToken: config.botToken, chatId: config.chatId, readAllowedUserIds: () => [SENDER_ID] },
      (text) => handler.handle(text),
    );
    poller.setPhotoHandler((fileId, caption) => handler.handlePhoto(fileId, caption));

    const run = poller.start();
    try {
      await vi.waitFor(() => { expect(offsets).toContain(203); }, { timeout: 60_000, interval: 250 });
    } finally {
      await receiptHandler.onCancel();
      poller.stop();
      await run.finally(restore);
    }

    expect(offsets).toEqual([0, 202, 203]);
    expect(download.mock.calls).toEqual([['e2e-receipt'], ['e2e-receipt']]);
    expect(collector.sentTexts.filter((text) => text.startsWith('📸 Send a photo'))).toHaveLength(1);
    expect(collector.sentTexts.filter((text) => text.includes('Receipt detected'))).toHaveLength(receiptsShown);
    expect(collector.sentTexts.filter((text) => text.includes('Select account'))).toHaveLength(1);
    expect(collector.sentTexts.some((text) => text.includes('Use /import_receipt first'))).toBe(false);
    expect(collector.sentTexts).not.toContain(SKIP_NOTICE);
  }, 90_000);
});
