import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';
import { TelegramCommandHandler } from '../../src/Services/TelegramCommandHandler.js';
import type { ImportMediator } from '../../src/Services/ImportMediator.js';
import type { IAuditEntry, IAuditLog } from '../../src/Services/AuditLogService.js';
import type { INotifier } from '../../src/Services/Notifications/INotifier.js';
import { succeed, fail, type IBatchResult } from '../../src/Types/Index.js';
import {
  assertProcedureSuccess, fakeBatchResult, fakeIAuditEntry, fakeIAuditEntryDuring,
  fakeImportJobResult,
} from '../helpers/factories.js';

const { mockGetRecent } = vi.hoisted(() => ({ mockGetRecent: vi.fn().mockReturnValue([]) }));

vi.mock('../../src/Logger/Index.js', () => ({
  getLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  createLogger: vi.fn(),
  getLogBuffer: vi.fn().mockReturnValue({ isEnabled: () => false }),
  LogFileReader: vi.fn().mockImplementation(function() { return { getRecent: mockGetRecent }; }),
  deriveLogFormat: vi.fn().mockReturnValue('words'),
}));

/** Test notifier whose methods remain Vitest mocks. */
type MockNotifier = {
  sendMessage: Mock<INotifier['sendMessage']>;
  sendSummary: Mock<INotifier['sendSummary']>;
  sendError: Mock<INotifier['sendError']>;
};

/** Creates a typed mock notifier for Telegram command tests. */
function createMockNotifier(): MockNotifier {
  return {
    sendMessage: vi.fn<INotifier['sendMessage']>().mockResolvedValue(undefined),
    sendSummary: vi.fn<INotifier['sendSummary']>().mockResolvedValue(undefined),
    sendError: vi.fn<INotifier['sendError']>().mockResolvedValue(undefined),
  };
}

/** Creates a mock ImportMediator with default happy-path behavior. */
function createMockMediator(): {
  requestImport: ReturnType<typeof vi.fn>;
  waitForBatch: ReturnType<typeof vi.fn>;
  isImporting: ReturnType<typeof vi.fn>;
  getLastResult: ReturnType<typeof vi.fn>;
  getLastRunTime: ReturnType<typeof vi.fn>;
  setPoller: ReturnType<typeof vi.fn>;
} {
  return {
    requestImport: vi.fn().mockReturnValue('batch-1'),
    waitForBatch: vi.fn().mockResolvedValue(fakeBatchResult({
      batchId: 'batch-1', source: 'telegram',
      jobs: [], totalDurationMs: 5000,
      successCount: 1, failureCount: 0,
    })),
    isImporting: vi.fn().mockReturnValue(false),
    getLastResult: vi.fn().mockReturnValue(null),
    getLastRunTime: vi.fn().mockReturnValue(null),
    setPoller: vi.fn(),
  };
}



/**
 * Creates a mock audit-log object with standard spies.
 * @param opts - Optional getRecent entries and method overrides.
 * @returns A mock audit-log compatible with TelegramCommandHandler.
 */
function createMockAuditLog(opts: {
  entries?: IAuditEntry[];
  lastFailed?: string[];
  consecutiveFailures?: number;
} = {}) {
  return {
    record: vi.fn<IAuditLog['record']>().mockReturnValue(succeed({ status: 'recorded' as const })),
    getRecent: vi.fn<IAuditLog['getRecent']>().mockReturnValue(succeed(opts.entries ?? [])),
    getLastFailedBanks: vi.fn<IAuditLog['getLastFailedBanks']>()
      .mockReturnValue(succeed(opts.lastFailed ?? [])),
    getConsecutiveFailures: vi.fn<IAuditLog['getConsecutiveFailures']>()
      .mockReturnValue(succeed(opts.consecutiveFailures ?? 0)),
  };
}

describe('TelegramCommandHandler', () => {
  let handler: TelegramCommandHandler;
  let mockMediator: ReturnType<typeof createMockMediator>;
  let mockNotifier: MockNotifier;

  beforeEach(() => {
    mockMediator = createMockMediator();
    mockNotifier = createMockNotifier();
    handler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
    });
    vi.clearAllMocks();
    mockGetRecent.mockReturnValue([]);
  });

  it('runs import on /scan', async () => {
    await handler.handle('/scan');

    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(expect.stringContaining('Starting import'));
    expect(mockMediator.requestImport).toHaveBeenCalledWith({ source: 'telegram', banks: undefined });
  });

  it('runs import on /import', async () => {
    await handler.handle('/import');
    expect(mockMediator.requestImport).toHaveBeenCalledWith({ source: 'telegram', banks: undefined });
  });

  it('/scan with single bank passes bank array to mediator', async () => {
    const mockGetBankNames = vi.fn().mockReturnValue(['discount', 'visaCal', 'oneZero']);
    handler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      getBankNames: mockGetBankNames,
    });

    await handler.handle('/scan discount');

    expect(mockMediator.requestImport).toHaveBeenCalledWith({ source: 'telegram', banks: ['discount'] });
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(expect.stringContaining('discount'));
  });

  it('/scan with multiple banks comma-separated', async () => {
    const mockGetBankNames = vi.fn().mockReturnValue(['discount', 'visaCal', 'oneZero']);
    handler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      getBankNames: mockGetBankNames,
    });

    await handler.handle('/scan visaCal,oneZero');

    expect(mockMediator.requestImport).toHaveBeenCalledWith({ source: 'telegram', banks: ['visaCal', 'oneZero'] });
  });

  it('/scan with unknown bank replies error and lists available', async () => {
    const mockGetBankNames = vi.fn().mockReturnValue(['discount', 'visaCal']);
    handler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      getBankNames: mockGetBankNames,
    });

    await handler.handle('/scan unknownBank');

    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('Unknown bank')
    );
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('discount')
    );
    expect(mockMediator.requestImport).not.toHaveBeenCalled();
  });

  it('/scan with empty bank list falls through to import', async () => {
    await handler.handle('/scan ');
    expect(mockMediator.requestImport).toHaveBeenCalledWith({ source: 'telegram', banks: undefined });
  });

  it('scan_all callback imports all banks (bypasses menu)', async () => {
    const mockGetBankNames = vi.fn().mockReturnValue(['discount', 'visaCal']);
    handler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      getBankNames: mockGetBankNames,
      sendScanMenu: vi.fn(),
    });

    await handler.handle('scan_all');

    expect(mockMediator.requestImport).toHaveBeenCalledWith({ source: 'telegram', banks: undefined });
  });

  it('scan:bankName callback imports that bank directly', async () => {
    const mockGetBankNames = vi.fn().mockReturnValue(['discount', 'visaCal']);
    handler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      getBankNames: mockGetBankNames,
    });

    await handler.handle('scan:discount');

    expect(mockMediator.requestImport).toHaveBeenCalledWith({ source: 'telegram', banks: ['discount'] });
  });

  it('/scan bank name is case-insensitive', async () => {
    const mockGetBankNames = vi.fn().mockReturnValue(['beinleumi', 'oneZero']);
    handler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      getBankNames: mockGetBankNames,
    });

    await handler.handle('/scan BEINLEUMI');  // uppercase, config has lowercase

    expect(mockMediator.requestImport).toHaveBeenCalledWith({ source: 'telegram', banks: ['beinleumi'] });
  });

  it('prevents concurrent imports on /scan', async () => {
    mockMediator.isImporting.mockReturnValue(true);

    await handler.handle('/scan');
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(expect.stringContaining('already running'));
    expect(mockMediator.requestImport).not.toHaveBeenCalled();
  });

  it('prevents concurrent imports on scan_all', async () => {
    mockMediator.isImporting.mockReturnValue(true);

    await handler.handle('scan_all');
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(expect.stringContaining('already running'));
    expect(mockMediator.requestImport).not.toHaveBeenCalled();
  });

  it('responds to /help', async () => {
    await handler.handle('/help');

    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(expect.stringContaining('Available Commands'));
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(expect.stringContaining('/scan'));
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(expect.stringContaining('/logs'));
  });

  it('responds to /start', async () => {
    await handler.handle('/start');
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(expect.stringContaining('Available Commands'));
  });

  it('responds to /status with no previous runs', async () => {
    await handler.handle('/status');
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(expect.stringContaining('No imports run yet'));
  });

  it('responds to /status after a run', async () => {
    mockMediator.getLastRunTime.mockReturnValue(new Date());
    mockMediator.getLastResult.mockReturnValue({ failureCount: 0 });
    await handler.handle('/status');

    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(expect.stringContaining('ago'));
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(expect.stringContaining('success'));
  });

  it('/status with lastTime but no lastResult does not show "(null)"', async () => {
    mockMediator.getLastRunTime.mockReturnValue(new Date());
    mockMediator.getLastResult.mockReturnValue(null);
    await handler.handle('/status');

    const msg = mockNotifier.sendMessage.mock.calls.at(-1)?.[0] as string;
    expect(msg).toContain('ago');
    expect(msg).not.toContain('null');
  });

  it('ignores unknown commands', async () => {
    await handler.handle('/unknown');
    expect(mockMediator.requestImport).not.toHaveBeenCalled();
  });

  it('/watch without runWatch shows hint message', async () => {
    await handler.handle('/watch');
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('Spending watch')
    );
  });

  // ─── /logs command tests ───

  it('/logs shows empty message when no entries', async () => {
    mockGetRecent.mockReturnValue([]);
    await handler.handle('/logs');
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(expect.stringContaining('No log entries'));
  });

  it('/logs shows recent entries from file', async () => {
    mockGetRecent.mockReturnValue(['line 1', 'line 2']);
    await handler.handle('/logs');
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(expect.stringContaining('line 1'));
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(expect.stringContaining('line 2'));
  });

  it('/logs with count parameter passes count to reader', async () => {
    mockGetRecent.mockReturnValue(['entry 8', 'entry 9', 'entry 10']);
    await handler.handle('/logs 3');
    const msg = mockNotifier.sendMessage.mock.calls.at(-1)?.[0] as string;
    expect(msg).toContain('entry 8');
    expect(msg).toContain('entry 9');
    expect(msg).toContain('entry 10');
    expect(mockGetRecent).toHaveBeenCalledWith(3);
  });

  it('/logs caps count at 150', async () => {
    mockGetRecent.mockReturnValue(['test']);
    await handler.handle('/logs 9999');
    expect(mockGetRecent).toHaveBeenCalledWith(150);
  });

  it('/logs handles non-numeric arg gracefully', async () => {
    mockGetRecent.mockReturnValue(['test']);
    await handler.handle('/logs abc');
    expect(mockGetRecent).toHaveBeenCalledWith(50); // DEFAULT_LOG_COUNT
  });

  it('/logs wraps output in pre tags', async () => {
    mockGetRecent.mockReturnValue(['formatted line']);
    await handler.handle('/logs');
    const msg = mockNotifier.sendMessage.mock.calls.at(-1)?.[0] as string;
    expect(msg).toContain('<pre>');
    expect(msg).toContain('</pre>');
  });

  it('/logs truncates long output to fit Telegram limit', async () => {
    mockGetRecent.mockReturnValue(Array.from({ length: 100 }, () => 'x'.repeat(100)));
    await handler.handle('/logs');
    const msg = mockNotifier.sendMessage.mock.calls.at(-1)?.[0] as string;
    expect(msg.length).toBeLessThanOrEqual(4096);
    expect(msg).toContain('...(earlier entries omitted)');
  });

  it('/logs does not truncate short output', async () => {
    mockGetRecent.mockReturnValue(['short']);
    await handler.handle('/logs');
    const msg = mockNotifier.sendMessage.mock.calls.at(-1)?.[0] as string;
    expect(msg).not.toContain('truncated');
  });

  // ─── /watch with runWatch provided ───

  it('/watch with runWatch: calls it and shows result', async () => {
    const mockRunWatch = vi.fn().mockResolvedValue('⚠️ Fast food: 120% of limit');
    const watchHandler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      runWatch: mockRunWatch,
    });
    await watchHandler.handle('/watch');
    expect(mockRunWatch).toHaveBeenCalled();
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(expect.stringContaining('Fast food'));
  });

  it('/watch with runWatch returning null shows default message', async () => {
    const mockRunWatch = vi.fn().mockResolvedValue(null);
    const watchHandler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      runWatch: mockRunWatch,
    });
    await watchHandler.handle('/watch');
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('All spending within limits')
    );
  });

  it('/watch with runWatch throwing shows error message', async () => {
    const mockRunWatch = vi.fn().mockRejectedValue(new Error('Timeout'));
    const watchHandler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      runWatch: mockRunWatch,
    });
    await watchHandler.handle('/watch');
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(expect.stringContaining('Watch error'));
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(expect.stringContaining('Timeout'));
  });

  // ─── /check_config ───

  it('/check_config without runValidate shows unavailable message', async () => {
    await handler.handle('/check_config');
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('unavailable')
    );
  });

  it('/check_config with runValidate calls it and sends report in <pre> block', async () => {
    const mockRunValidate = vi.fn().mockResolvedValue('All checks passed ✓');
    const validateHandler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      runValidate: mockRunValidate,
    });
    await validateHandler.handle('/check_config');
    expect(mockRunValidate).toHaveBeenCalled();
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('All checks passed')
    );
  });

  it('/check_config with runValidate throwing shows error message', async () => {
    const mockRunValidate = vi.fn().mockRejectedValue(new Error('load failed'));
    const validateHandler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      runValidate: mockRunValidate,
    });
    await validateHandler.handle('/check_config');
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('Validation error')
    );
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('load failed')
    );
  });

  it('/check_config shows budget not found when syncId is wrong', async () => {
    const report = [
      '[PASS] Actual server reachable: http://localhost:5006 (200)',
      '[FAIL] Budget "bad-uuid" not found — check syncId in Settings → Advanced',
    ].join('\n');
    const validateHandler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      runValidate: vi.fn().mockResolvedValue(report),
    });
    await validateHandler.handle('/check_config');
    const msg = mockNotifier.sendMessage.mock.calls.at(-1)?.[0] as string;
    expect(msg).toContain('not found');
    expect(msg).toContain('syncId');
  });

  it('/check_config shows budget found when syncId is correct', async () => {
    const report = [
      '[PASS] Actual server reachable: http://localhost:5006 (200)',
      '[PASS] Budget 12345678… found on server',
    ].join('\n');
    const validateHandler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      runValidate: vi.fn().mockResolvedValue(report),
    });
    await validateHandler.handle('/check_config');
    const msg = mockNotifier.sendMessage.mock.calls.at(-1)?.[0] as string;
    expect(msg).toContain('found on server');
    expect(msg).not.toContain('not found');
  });

  // ─── /preview ───

  it('/preview requests dry run via mediator', async () => {
    await handler.handle('/preview');
    expect(mockMediator.requestImport).toHaveBeenCalledWith({
      source: 'telegram', extraEnv: { DRY_RUN: 'true' },
    });
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('completed')
    );
  });

  it('/preview blocks when import already running', async () => {
    mockMediator.isImporting.mockReturnValue(true);
    await handler.handle('/preview');
    expect(mockMediator.requestImport).not.toHaveBeenCalled();
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('already running')
    );
  });

  /**
   * Sets up a failed batch response on the mock mediator.
   * @param durationMs - Total duration in milliseconds.
   * @returns The batch the mediator reports.
   */
  function setupFailedBatch(durationMs = 5000): IBatchResult {
    const batch = fakeBatchResult({
      batchId: 'batch-1', source: 'telegram',
      jobs: [], totalDurationMs: durationMs,
      successCount: 0, failureCount: 1,
    });
    mockMediator.waitForBatch.mockResolvedValue(batch);
    return batch;
  }

  /**
   * Runs /scan with an audit-log handler and returns the error message.
   * @param auditLog - The mock audit-log to attach.
   * @returns The 'Import failed' message string, or undefined.
   */
  async function scanAndGetError(auditLog: IAuditLog): Promise<string | undefined> {
    const auditHandler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      auditLog,
    });
    await auditHandler.handle('/scan');
    const calls = mockNotifier.sendMessage.mock.calls.map((c: string[]) => c[0]);
    return calls.find((m: string) => m.includes('Import failed'));
  }

  /**
   * Runs /scan with an audit-log handler and returns the partial-run message.
   * @param auditLog - The mock audit-log to attach.
   * @returns The '⚠️ Partial import' message string, or undefined.
   */
  async function scanAndGetPartial(auditLog: IAuditLog): Promise<string | undefined> {
    const auditHandler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      auditLog,
    });
    await auditHandler.handle('/scan');
    const calls = mockNotifier.sendMessage.mock.calls.map((c: string[]) => c[0]);
    return calls.find((m: string) => m.includes('banks OK'));
  }

  // ─── buildBatchErrorReply with auditLog ───

  it('/scan failure with fresh audit log builds detailed error reply', async () => {
    const batch = setupFailedBatch();
    const mockAuditLog = createMockAuditLog({
      entries: [fakeIAuditEntryDuring(batch, {
        totalBanks: 2, successfulBanks: 1, failedBanks: 1,
        totalTransactions: 3, successRate: 50,
        banks: [{ name: 'discount', status: 'failure', error: 'Auth timeout', txns: 0 }],
      })],
      lastFailed: ['discount'],
    });
    const errMsg = await scanAndGetError(mockAuditLog);
    expect(errMsg).toBeDefined();
    expect(errMsg).toContain('discount');
    expect(errMsg).toContain('1/2 banks had errors');
  });

  it('/scan failure with stale audit entry shows generic error', async () => {
    setupFailedBatch(1000);
    const mockAuditLog = createMockAuditLog({
      entries: [fakeIAuditEntry({
        timestamp: '2020-01-01T00:00:00.000Z',
        totalBanks: 7, successfulBanks: 5, failedBanks: 2,
        totalTransactions: 100, totalDuration: 30000, successRate: 71,
        banks: [
          { name: 'discount', status: 'failure', error: 'Auth timeout', txns: 0 },
          { name: 'leumi', status: 'failure', error: 'Network error', txns: 0 },
        ],
      })],
    });
    const errMsg = await scanAndGetError(mockAuditLog);
    expect(errMsg).toBeDefined();
    expect(errMsg).toContain('Use /logs for details');
    expect(errMsg).not.toContain('2/7');
    expect(errMsg).not.toContain('discount');
  });

  it('/scan failure with fresh audit entry but zero failed banks shows generic error', async () => {
    const batch = setupFailedBatch(3000);
    const mockAuditLog = createMockAuditLog({
      entries: [fakeIAuditEntryDuring(batch, {
        successfulBanks: 1, failedBanks: 0,
        totalTransactions: 5, totalDuration: 3000, successRate: 100,
        banks: [{ name: 'discount', status: 'success', txns: 5 }],
      })],
    });
    const errMsg = await scanAndGetError(mockAuditLog);
    expect(errMsg).toBeDefined();
    expect(errMsg).toContain('Use /logs for details');
    expect(errMsg).not.toContain('banks had errors');
  });

  it('/scan failure without audit log shows generic error', async () => {
    setupFailedBatch(3000);
    // No auditLog provided — handler uses default (undefined)
    await handler.handle('/scan');
    const calls = mockNotifier.sendMessage.mock.calls.map((c: string[]) => c[0]);
    const errMsg = calls.find((m: string) => m.includes('Import failed'));
    expect(errMsg).toContain('Use /logs for details');
  });

  // ─── Regression: one failed bank must not read as a total failure ───

  it('/scan reports a partial run when only one per-bank job failed', async () => {
    const batch = fakeBatchResult({
      batchId: 'batch-2', source: 'telegram', totalDurationMs: 4000,
      successCount: 2, failureCount: 1,
      jobs: [
        fakeImportJobResult('discount', 0),
        fakeImportJobResult('visaCal', 0),
        fakeImportJobResult('oneZero', 1),
      ],
    });
    mockMediator.waitForBatch.mockResolvedValue(batch);
    const mockAuditLog = createMockAuditLog({
      entries: [fakeIAuditEntryDuring(batch, {
        totalBanks: 1, successfulBanks: 0, failedBanks: 1,
        banks: [{ name: 'oneZero', status: 'failure', error: 'Auth timeout', txns: 0 }],
      })],
    });
    const errMsg = await scanAndGetPartial(mockAuditLog);
    expect(errMsg).toContain('2/3 banks OK, 1 failed');
    expect(errMsg).toContain('oneZero');
    expect(errMsg).not.toContain('Import failed');
  });

  it('/scan with menu but empty bank list falls through to import', async () => {
    const mockGetBankNames = vi.fn().mockReturnValue([]);
    handler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      getBankNames: mockGetBankNames,
      sendScanMenu: vi.fn(),
    });
    await handler.handle('/scan');
    expect(mockMediator.requestImport).toHaveBeenCalled();
  });

  // ─── Canary: maybeSendScanMenu must read sendScanMenu's Procedure result ───

  it('/scan reports menu-sent and skips import when sendScanMenu succeeds (Procedure contract)', async () => {
    const mockGetBankNames = vi.fn().mockReturnValue(['discount', 'visaCal']);
    const mockSendScanMenu = vi.fn().mockResolvedValue(succeed({ status: 'menu-sent' }));
    handler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      getBankNames: mockGetBankNames,
      sendScanMenu: mockSendScanMenu,
    });
    const out = await handler.handle('/scan');
    expect(mockSendScanMenu).toHaveBeenCalledWith(['discount', 'visaCal']);
    expect(mockMediator.requestImport).not.toHaveBeenCalled();
    expect(out.success).toBe(true);
    if (out.success) expect(out.data.status).toBe('menu-sent');
  });

  it('/scan falls back to direct import when sendScanMenu returns fail (Procedure contract)', async () => {
    const mockGetBankNames = vi.fn().mockReturnValue(['discount', 'visaCal']);
    const mockSendScanMenu = vi.fn().mockResolvedValue(fail('Telegram API error 429'));
    handler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      getBankNames: mockGetBankNames,
      sendScanMenu: mockSendScanMenu,
    });
    await handler.handle('/scan');
    expect(mockSendScanMenu).toHaveBeenCalled();
    expect(mockMediator.requestImport).toHaveBeenCalled();
  });

  // ─── Regression: whitespace-only bankArg must trigger the menu, not an empty import ───

  it('/scan with whitespace-only argument opens the scan menu (does not run import with empty bank list)', async () => {
    const mockGetBankNames = vi.fn().mockReturnValue(['discount', 'visaCal']);
    const mockSendScanMenu = vi.fn().mockResolvedValue(succeed({ status: 'menu-sent' }));
    handler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      getBankNames: mockGetBankNames,
      sendScanMenu: mockSendScanMenu,
    });
    const out = await handler.handle('/scan    ');
    expect(mockSendScanMenu).toHaveBeenCalledWith(['discount', 'visaCal']);
    expect(mockMediator.requestImport).not.toHaveBeenCalled();
    expect(out.success).toBe(true);
    if (out.success) expect(out.data.status).toBe('menu-sent');
  });

  // ─── Canary: runImportPipeline must surface mediator errors via reply ───

  it('/scan surfaces mediator errors as a normalized failure reply', async () => {
    mockMediator.requestImport.mockImplementation(() => {
      throw new Error('mediator-exploded');
    });
    await handler.handle('/scan ');
    const calls = mockNotifier.sendMessage.mock.calls.map((c: string[]) => c[0]);
    // CR F4 fix: error details sanitized to prevent PII/secret leaks
    expect(calls.some((m: string) => m.includes('Import failed') && m.includes('Check logs'))).toBe(true);
  });

  // ─── Regression: import pipeline failures must NOT be masked as `already-running` ───
  // PR #419 CR cycle 1 F2: executeImport / preview previously coerced ANY pipeline
  // failure to `succeed({ status: 'already-running' })`, hiding real mediator errors.
  // Status now propagates the underlying message (`already-running` vs `import-error`).

  it('/scan returns status=import-error when mediator throws (no longer masked as already-running)', async () => {
    mockMediator.requestImport.mockImplementation(() => {
      throw new Error('mediator-exploded');
    });
    const out = await handler.handle('/scan ');
    expect(out.success).toBe(true);
    if (out.success) expect(out.data.status).toBe('import-error');
  });

  it('/scan returns status=already-running when mediator refuses with no batchId', async () => {
    mockMediator.requestImport.mockReturnValue(null as unknown as string);
    const out = await handler.handle('/scan ');
    expect(out.success).toBe(true);
    if (out.success) expect(out.data.status).toBe('already-running');
  });

  it('/preview returns status=import-error when mediator throws (no longer masked as already-running)', async () => {
    mockMediator.requestImport.mockImplementation(() => {
      throw new Error('preview-exploded');
    });
    const out = await handler.handle('/preview');
    expect(out.success).toBe(true);
    if (out.success) expect(out.data.status).toBe('import-error');
  });

  it('/preview returns status=already-running when mediator refuses with no batchId', async () => {
    mockMediator.requestImport.mockReturnValue(null as unknown as string);
    const out = await handler.handle('/preview');
    expect(out.success).toBe(true);
    if (out.success) expect(out.data.status).toBe('already-running');
  });

  // ─── appendRecentHistory with entries ───

  it('/status with audit entries calls formatAuditEntry for each', async () => {
    mockMediator.getLastRunTime.mockReturnValue(null);
    const mockAuditLog = createMockAuditLog({
      entries: [
        fakeIAuditEntry({
          timestamp: '2026-02-28T14:30:00.000Z',
          successfulBanks: 1, failedBanks: 0,
          totalTransactions: 5, totalDuration: 3000, successRate: 100,
        }),
        fakeIAuditEntry({
          timestamp: '2026-02-27T10:00:00.000Z',
          totalDuration: 1000,
        }),
      ],
    });
    const auditHandler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      auditLog: mockAuditLog,
    });
    await auditHandler.handle('/status');
    const msg = mockNotifier.sendMessage.mock.calls.at(-1)?.[0] as string;
    expect(msg).toContain('Recent imports');
    expect(msg).toContain('✅');
    expect(msg).toContain('⚠️');
  });

  // ─── timeSince direct branch coverage ───

  it('timeSince shows minutes (60-3599s)', async () => {
    mockMediator.getLastRunTime.mockReturnValue(new Date(Date.now() - 120_000));
    mockMediator.getLastResult.mockReturnValue({ failureCount: 0 });
    await handler.handle('/status');
    const msg = mockNotifier.sendMessage.mock.calls.at(-1)?.[0] as string;
    expect(msg).toMatch(/2m ago/);
  });

  it('timeSince shows hours (3600s+)', async () => {
    mockMediator.getLastRunTime.mockReturnValue(new Date(Date.now() - 7200_000));
    mockMediator.getLastResult.mockReturnValue({ failureCount: 0 });
    await handler.handle('/status');
    const msg = mockNotifier.sendMessage.mock.calls.at(-1)?.[0] as string;
    expect(msg).toMatch(/2h ago/);
  });

  it('reply catch block is exercised when sendMessage throws', async () => {
    mockNotifier.sendMessage.mockRejectedValueOnce(new Error('Network'));
    await expect(handler.handle('/help')).resolves.not.toThrow();
  });

  it.each([
    ['a query reply', '/help'],
    ['an import reply', '/scan'],
  ])('warns with the reason when %s cannot be sent', async (_label, command) => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const loggedHandler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      logger,
    });
    mockNotifier.sendMessage.mockRejectedValue(new Error('Network'));

    await loggedHandler.handle(command);

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Network'));
  });

  // ─── /retry command ───

  it('/retry with failed banks triggers import for those banks only', async () => {
    const mockAuditLog = createMockAuditLog({ lastFailed: ['discount', 'amex'] });
    const retryHandler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      auditLog: mockAuditLog,
    });
    await retryHandler.handle('/retry');
    expect(mockMediator.requestImport).toHaveBeenCalledWith({
      source: 'telegram', banks: ['discount', 'amex'],
    });
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('Retrying 2 failed bank(s)')
    );
  });

  it('/retry with no failures replies no failed banks', async () => {
    const mockAuditLog = createMockAuditLog();
    const retryHandler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      auditLog: mockAuditLog,
    });
    await retryHandler.handle('/retry');
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('No failed banks to retry')
    );
    expect(mockMediator.requestImport).not.toHaveBeenCalled();
  });

  it('/retry with empty audit log replies no failed banks', async () => {
    // No auditLog provided
    await handler.handle('/retry');
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('No failed banks to retry')
    );
  });

  it('/retry while import running shows already running', async () => {
    mockMediator.isImporting.mockReturnValue(true);
    await handler.handle('/retry');
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('already running')
    );
  });

  it('/retry is listed in /help output', async () => {
    await handler.handle('/help');
    const msg = mockNotifier.sendMessage.mock.calls.at(-1)?.[0] as string;
    expect(msg).toContain('/retry');
  });

  // ─── Receipt import routing ───

  it('handlePhoto returns not-configured when no receipt handler', async () => {
    const result = await handler.handlePhoto('file-id');
    assertProcedureSuccess(result);
    expect(result.data.status).toBe('receipt-not-configured');
  });

  it('handlePhoto delegates to receipt handler when configured', async () => {
    const mockReceipt = {
      start: vi.fn().mockResolvedValue(succeed({ status: 'awaiting-photo' })),
      handlePhoto: vi.fn().mockResolvedValue(succeed({ status: 'processed' })),
      onConfirm: vi.fn().mockResolvedValue(succeed({ status: 'ok' })),
      onChooseDifferent: vi.fn().mockResolvedValue(succeed({ status: 'ok' })),
      onCancel: vi.fn().mockResolvedValue(succeed({ status: 'ok' })),
      onAccountSelected: vi.fn().mockResolvedValue(succeed({ status: 'ok' })),
      onCategorySelected: vi.fn().mockResolvedValue(succeed({ status: 'ok' })),
    };
    const receiptHandler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      receiptHandler: mockReceipt as never,
    });
    const result = await receiptHandler.handlePhoto('file-123');
    expect(mockReceipt.handlePhoto).toHaveBeenCalledWith('file-123');
    assertProcedureSuccess(result);
    expect(result.data.status).toBe('processed');
  });

  it('/import_receipt delegates to receipt handler start', async () => {
    const mockReceipt = { start: vi.fn().mockResolvedValue(succeed({ status: 'awaiting-photo' })) };
    const receiptHandler = new TelegramCommandHandler({
      mediator: mockMediator as unknown as ImportMediator,
      notifier: mockNotifier,
      receiptHandler: mockReceipt as never,
    });
    await receiptHandler.handle('/import_receipt');
    expect(mockReceipt.start).toHaveBeenCalled();
  });

  it('/import_receipt without handler replies not configured', async () => {
    await handler.handle('/import_receipt');
    expect(mockNotifier.sendMessage).toHaveBeenCalledWith(expect.stringContaining('not configured'));
  });

  it('receipt_confirm routes to onConfirm', async () => {
    const mockReceipt = { onConfirm: vi.fn().mockResolvedValue(succeed({ status: 'ok' })) };
    const rh = new TelegramCommandHandler({ mediator: mockMediator as unknown as ImportMediator, notifier: mockNotifier, receiptHandler: mockReceipt as never });
    await rh.handle('receipt_confirm');
    expect(mockReceipt.onConfirm).toHaveBeenCalled();
  });

  it('receipt_choose routes to onChooseDifferent', async () => {
    const mockReceipt = { onChooseDifferent: vi.fn().mockResolvedValue(succeed({ status: 'ok' })) };
    const rh = new TelegramCommandHandler({ mediator: mockMediator as unknown as ImportMediator, notifier: mockNotifier, receiptHandler: mockReceipt as never });
    await rh.handle('receipt_choose');
    expect(mockReceipt.onChooseDifferent).toHaveBeenCalled();
  });

  it('receipt_cancel routes to onCancel', async () => {
    const mockReceipt = { onCancel: vi.fn().mockResolvedValue(succeed({ status: 'ok' })) };
    const rh = new TelegramCommandHandler({ mediator: mockMediator as unknown as ImportMediator, notifier: mockNotifier, receiptHandler: mockReceipt as never });
    await rh.handle('receipt_cancel');
    expect(mockReceipt.onCancel).toHaveBeenCalled();
  });

  it('receipt_acc:uuid routes to onAccountSelected', async () => {
    const mockReceipt = { onAccountSelected: vi.fn().mockResolvedValue(succeed({ status: 'ok' })) };
    const rh = new TelegramCommandHandler({ mediator: mockMediator as unknown as ImportMediator, notifier: mockNotifier, receiptHandler: mockReceipt as never });
    await rh.handle('receipt_acc:acc-123');
    expect(mockReceipt.onAccountSelected).toHaveBeenCalledWith('acc-123');
  });

  it('receipt_cat:uuid routes to onCategorySelected', async () => {
    const mockReceipt = { onCategorySelected: vi.fn().mockResolvedValue(succeed({ status: 'ok' })) };
    const rh = new TelegramCommandHandler({ mediator: mockMediator as unknown as ImportMediator, notifier: mockNotifier, receiptHandler: mockReceipt as never });
    await rh.handle('receipt_cat:cat-456');
    expect(mockReceipt.onCategorySelected).toHaveBeenCalledWith('cat-456');
  });

  // ─── formatBankError with advice ───

  it('error reply includes advice for known scraper error code', async () => {
    const batch = setupFailedBatch();
    const mockAuditLog = createMockAuditLog({
      entries: [fakeIAuditEntryDuring(batch, {
        banks: [{ name: 'discount', status: 'failure', error: 'INVALID_PASSWORD', txns: 0 }],
      })],
      lastFailed: ['discount'],
    });
    const errMsg = await scanAndGetError(mockAuditLog);
    expect(errMsg).toContain('Verify your password');
  });

  it('error reply shows no advice for unknown error', async () => {
    const batch = setupFailedBatch();
    const mockAuditLog = createMockAuditLog({
      entries: [fakeIAuditEntryDuring(batch, {
        banks: [{ name: 'discount', status: 'failure', error: 'SomeRandomError', txns: 0 }],
      })],
      lastFailed: ['discount'],
    });
    const errMsg = await scanAndGetError(mockAuditLog);
    expect(errMsg).not.toContain('💡');
  });

  // ─── consecutive failure warnings ───

  it('shows warning when bank failed 3+ times in a row', async () => {
    const batch = setupFailedBatch();
    const mockAuditLog = createMockAuditLog({
      entries: [fakeIAuditEntryDuring(batch, {
        banks: [{ name: 'discount', status: 'failure', error: 'Error', txns: 0 }],
      })],
      lastFailed: ['discount'],
      consecutiveFailures: 3,
    });
    const errMsg = await scanAndGetError(mockAuditLog);
    expect(errMsg).toContain('Failed 3 times in a row');
  });

  it('no consecutive failure warning when streak below 3', async () => {
    const batch = setupFailedBatch();
    const mockAuditLog = createMockAuditLog({
      entries: [fakeIAuditEntryDuring(batch, {
        banks: [{ name: 'discount', status: 'failure', error: 'Error', txns: 0 }],
      })],
      lastFailed: ['discount'],
      consecutiveFailures: 2,
    });
    const errMsg = await scanAndGetError(mockAuditLog);
    expect(errMsg).not.toContain('Failed');
    expect(errMsg).not.toContain('🚨');
  });
});
