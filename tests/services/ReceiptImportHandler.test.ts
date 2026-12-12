import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';
import type { INotifier } from '../../src/Services/Notifications/INotifier.js';
import type TelegramNotifier from '../../src/Services/Notifications/TelegramNotifier.js';
import { ReceiptImportFlow } from '../../src/Services/Receipt/ReceiptImportFlow.js';
import type { IReceiptFlowContext, IReceiptState } from '../../src/Services/Receipt/Types.js';
import { ReceiptImportHandler } from '../../src/Services/ReceiptImportHandler.js';
import type { IReceiptActualApi } from '../../src/Services/ReceiptImportHandler.js';
import ReceiptOcrService from '../../src/Services/ReceiptOcrService.js';
import TelegramPollHttp from '../../src/Services/TelegramPollHttp.js';
import TelegramUpdateDispatcher from '../../src/Services/TelegramUpdateDispatcher.js';
import type { ITelegramUpdate } from '../../src/Types/Index.js';
import { succeed, fail } from '../../src/Types/ProcedureHelpers.js';
import { assertProcedureSuccess } from '../helpers/factories.js';

/** Mock INotifier with Vitest spy methods used in tests. */
type MockNotifier = {
  sendMessage: Mock<INotifier['sendMessage']>;
  sendSummary: Mock<INotifier['sendSummary']>;
  sendError: Mock<INotifier['sendError']>;
};
/** Mock TelegramNotifier methods used in receipt handler tests. */
type MockTelegramNotifier = MockNotifier & {
  downloadPhoto: Mock<TelegramNotifier['downloadPhoto']>;
  sendInlineMenu: Mock<TelegramNotifier['sendInlineMenu']>;
  sendScanMenu: Mock<TelegramNotifier['sendScanMenu']>;
};

const mockLogger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

/** Formats a date as DD/MM/YYYY for OCR test fixtures. */
function todayDDMMYYYY(): string {
  const d = new Date();
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return `${dd}/${mm}/${String(d.getFullYear())}`;
}
const TODAY = todayDDMMYYYY();

vi.mock('../../src/Logger/Index.js', () => ({
  getLogger: () => mockLogger,
  createLogger: vi.fn(),
  deriveLogFormat: vi.fn().mockReturnValue('words'),
}));

/** Creates a mock notifier for tests. */
function createMockNotifier(): MockNotifier {
  return {
    sendMessage: vi.fn<INotifier['sendMessage']>().mockResolvedValue(undefined),
    sendSummary: vi.fn<INotifier['sendSummary']>().mockResolvedValue(undefined),
    sendError: vi.fn<INotifier['sendError']>().mockResolvedValue(undefined),
  };
}

/** Creates a mock TelegramNotifier for tests. */
function createMockTelegramNotifier(): MockTelegramNotifier {
  return {
    ...createMockNotifier(),
    downloadPhoto: vi.fn<TelegramNotifier['downloadPhoto']>()
      .mockResolvedValue(succeed(Buffer.from('fake-image'))),
    sendInlineMenu: vi.fn<TelegramNotifier['sendInlineMenu']>()
      .mockResolvedValue(succeed({ status: 'menu-sent' })),
    sendScanMenu: vi.fn<TelegramNotifier['sendScanMenu']>()
      .mockResolvedValue(succeed({ status: 'menu-sent' })),
  };
}

/** Creates a mock Actual Budget API for tests. */
function createMockApi() {
  return {
    getAccounts: vi.fn<IReceiptActualApi['getAccounts']>().mockResolvedValue([
      { id: 'acc-1', name: 'Checking' },
      { id: 'acc-2', name: 'Credit Card' },
    ]),
    getCategories: vi.fn<IReceiptActualApi['getCategories']>().mockResolvedValue([
      { id: 'cat-1', name: 'Groceries' },
      { id: 'cat-2', name: 'Dining' },
    ]),
    q: vi.fn<IReceiptActualApi['q']>().mockReturnValue({
      filter: () => ({
        select: () => ({
          orderBy: () => 'mock-query',
        }),
      }),
    }),
    aqlQuery: vi.fn<IReceiptActualApi['aqlQuery']>().mockResolvedValue({ data: [] }),
    importTransactions: vi.fn<IReceiptActualApi['importTransactions']>()
      .mockResolvedValue(undefined),
  };
}

describe('ReceiptImportHandler', () => {
  let handler: ReceiptImportHandler;
  let mockNotifier: ReturnType<typeof createMockNotifier>;
  let mockTgNotifier: ReturnType<typeof createMockTelegramNotifier>;
  let mockApi: ReturnType<typeof createMockApi>;
  let mockOcr: ReceiptOcrService;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockNotifier = createMockNotifier();
    mockTgNotifier = createMockTelegramNotifier();
    mockApi = createMockApi();
    mockOcr = new ReceiptOcrService();

    handler = new ReceiptImportHandler({
      ocr: mockOcr,
      notifier: mockNotifier,
      telegramNotifier: mockTgNotifier as unknown as TelegramNotifier,
      api: mockApi,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('start', () => {
    it('sends prompt and sets state to awaiting_photo', async () => {
      const result = await handler.start();
      expect(result.success).toBe(true);
      assertProcedureSuccess(result);
      expect(result.data.status).toBe('awaiting-photo');
      expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
        expect.stringContaining('Send a photo')
      );
      expect(handler.isAwaitingPhoto).toBe(true);
    });
  });

  describe('handlePhoto', () => {
    it('rejects photo when not awaiting', async () => {
      const result = await handler.handlePhoto('file-123');
      expect(result.success).toBe(true);
      assertProcedureSuccess(result);
      expect(result.data.status).toBe('unexpected-photo');
      expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
        expect.stringContaining('/import_receipt first')
      );
    });

    it('processes photo after start', async () => {
      mockTgNotifier.downloadPhoto.mockResolvedValue(
        succeed(Buffer.from('fake-receipt-image'))
      );
      vi.spyOn(mockOcr, 'recognize').mockResolvedValue(
        succeed({ text: `Super-Pharm\n${TODAY}\n₪125.50` })
      );
      await handler.start();
      const result = await handler.handlePhoto('file-123');
      expect(result.success).toBe(true);
      expect(mockTgNotifier.downloadPhoto).toHaveBeenCalledWith('file-123');
      expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
        expect.stringContaining('Receipt detected')
      );
    });

    it('keeps waiting for the photo when its download fails, logging why', async () => {
      mockTgNotifier.downloadPhoto.mockResolvedValue(
        fail('HTTP 404')
      );
      await handler.start();
      const result = await handler.handlePhoto('bad-file');
      expect(result.success).toBe(false);
      expect(handler.isAwaitingPhoto).toBe(true);
      expect(mockNotifier.sendMessage).not.toHaveBeenCalledWith(
        expect.stringContaining('HTTP 404')
      );
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'Receipt photo download failed',
        { event: 'receipt-photo-download-failed', reason: 'HTTP 404' },
      );
    });

    it('downloads the photo again when the poller retries it in the batch that started the import', async () => {
      mockTgNotifier.downloadPhoto
        .mockResolvedValueOnce(fail('Photo download failed: 502'))
        .mockResolvedValue(succeed(Buffer.from('fake-receipt-image')));
      vi.spyOn(mockOcr, 'recognize').mockResolvedValue(
        succeed({ text: `Super-Pharm\n${TODAY}\n₪125.50` })
      );
      const http = new TelegramPollHttp('test-token');
      const skipNotice = vi.spyOn(http, 'sendMessage').mockResolvedValue(succeed({ status: 'sent' }));
      const dispatcher = new TelegramUpdateDispatcher(http, {
        chatId: '999', startedAt: 0, attempts: new Map(),
        onText: () => handler.start(),
        onPhoto: fileId => handler.handlePhoto(fileId),
      });
      const owner = { chat: { id: 999 }, from: { id: 999, is_bot: false } };
      const command: ITelegramUpdate = {
        update_id: 42, message: { ...owner, date: 42, text: '/import_receipt' },
      };
      const photo: ITelegramUpdate = {
        update_id: 43,
        message: {
          ...owner, date: 43,
          photo: [{ file_id: 'receipt', file_unique_id: 'r1', width: 800, height: 1200 }],
        },
      };

      const first = await dispatcher.apply({ ok: true, result: [command, photo] });
      const retried = await dispatcher.apply({ ok: true, result: [photo] });

      expect(first).toEqual(succeed({
        nextOffset: 43, retry: expect.objectContaining({ afterMs: 5000 }),
      }));
      expect(retried).toEqual(succeed({ nextOffset: 44 }));
      expect(mockTgNotifier.downloadPhoto).toHaveBeenCalledTimes(2);
      expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
        expect.stringContaining('Receipt detected')
      );
      expect(skipNotice).not.toHaveBeenCalled();
    });

    it.each([
      { menu: 'smart-match', previousImports: [{ account: 'acc-1', category: 'cat-1' }], title: 'Found previous import' },
      { menu: 'account', previousImports: [], title: 'Select account' },
    ])('keeps waiting for the photo until its $menu menu is sent, so a retry sends it', async ({ previousImports, title }) => {
      mockApi.aqlQuery.mockResolvedValue({ data: previousImports });
      vi.spyOn(mockOcr, 'recognize').mockResolvedValue(
        succeed({ text: `Super-Pharm\n${TODAY}\n₪50` })
      );
      mockTgNotifier.sendInlineMenu.mockResolvedValueOnce(fail('sendInlineMenu error: 502'));
      await handler.start();

      const first = await handler.handlePhoto('receipt');
      const isWaitingAfterFailure = handler.isAwaitingPhoto;
      const retried = await handler.handlePhoto('receipt');

      expect(first.success).toBe(false);
      expect(isWaitingAfterFailure).toBe(true);
      expect(retried).toEqual(succeed({ status: 'menu-sent' }));
      expect(handler.isAwaitingPhoto).toBe(false);
      expect(mockTgNotifier.sendInlineMenu).toHaveBeenCalledTimes(2);
      expect(mockTgNotifier.sendInlineMenu).toHaveBeenLastCalledWith(
        expect.stringContaining(title), expect.any(Array)
      );
      expect(mockNotifier.sendMessage).not.toHaveBeenCalledWith(
        expect.stringContaining('Use /import_receipt first')
      );
    });

    it.each<{ event: string; next: IReceiptState }>([
      { event: 'its timeout fires', next: { phase: 'idle', flowId: 0 } },
      { event: 'a new /import_receipt starts', next: { phase: 'awaiting_photo', flowId: 8 } },
    ])('leaves the flow that replaced it alone when it is replaced while its menu is being sent, as when $event', async ({ next }) => {
      vi.spyOn(mockOcr, 'recognize').mockResolvedValue(
        succeed({ text: `Super-Pharm\n${TODAY}\n₪50` })
      );
      let state: IReceiptState = { phase: 'awaiting_photo', flowId: 7 };
      const ctx: IReceiptFlowContext = {
        get state() { return state; },
        reset: () => { state = { phase: 'idle', flowId: 0 }; },
      };
      const flow = new ReceiptImportFlow({
        ocr: mockOcr, notifier: mockNotifier,
        telegramNotifier: mockTgNotifier as unknown as TelegramNotifier, api: mockApi,
      }, ctx);
      mockTgNotifier.sendInlineMenu.mockImplementationOnce(() => {
        state = { ...next };
        return Promise.resolve(succeed({ status: 'menu-sent' }));
      });

      await flow.processPhoto('receipt');

      expect(mockTgNotifier.sendInlineMenu).toHaveBeenCalledWith(
        expect.stringContaining('Select account'), expect.any(Array)
      );
      expect(state).toEqual(next);
    });

    it('reports OCR failure', async () => {
      vi.spyOn(mockOcr, 'recognize').mockResolvedValue(
        fail('OCR engine error')
      );
      await handler.start();
      const result = await handler.handlePhoto('file-123');
      expect(result.success).toBe(false);
      expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
        expect.stringContaining('OCR engine error')
      );
    });
  });

  describe('smart payee matching', () => {
    it('shows smart match when previous transaction found', async () => {
      mockApi.aqlQuery.mockResolvedValue({
        data: [{ account: 'acc-1', category: 'cat-1' }],
      });
      vi.spyOn(mockOcr, 'recognize').mockResolvedValue(
        succeed({ text: `Super-Pharm\n${TODAY}\n₪50` })
      );
      await handler.start();
      await handler.handlePhoto('file-123');
      expect(mockTgNotifier.sendInlineMenu).toHaveBeenCalledWith(
        expect.stringContaining('Found previous import'),
        expect.arrayContaining([
          expect.arrayContaining([
            expect.objectContaining({ callback_data: 'receipt_confirm' }),
          ]),
        ])
      );
    });

    it('shows account menu when no match found', async () => {
      mockApi.aqlQuery.mockResolvedValue({ data: [] });
      vi.spyOn(mockOcr, 'recognize').mockResolvedValue(
        succeed({ text: `New Store\n${TODAY}\n₪30` })
      );
      await handler.start();
      await handler.handlePhoto('file-123');
      expect(mockTgNotifier.sendInlineMenu).toHaveBeenCalledWith(
        expect.stringContaining('Select account'),
        expect.any(Array)
      );
    });
  });

  describe('account and category selection', () => {
    it('shows category menu after account selection', async () => {
      await handler.onAccountSelected('acc-1');
      expect(mockTgNotifier.sendInlineMenu).toHaveBeenCalledWith(
        expect.stringContaining('Select category'),
        expect.any(Array)
      );
    });

    it('executes import after category selection and writes to API', async () => {
      vi.spyOn(mockOcr, 'recognize').mockResolvedValue(
        succeed({ text: `Store\n${TODAY}\n₪100` })
      );
      await handler.start();
      await handler.handlePhoto('file-123');
      await handler.onAccountSelected('acc-1');
      const result = await handler.onCategorySelected('cat-1');
      expect(result.success).toBe(true);
      expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
        expect.stringContaining('Imported')
      );
      expect(mockApi.importTransactions).toHaveBeenCalledTimes(1);
      expect(mockApi.importTransactions).toHaveBeenCalledWith(
        'acc-1',
        expect.arrayContaining([expect.objectContaining({ category: 'cat-1' })])
      );
    });

    it('skips smart match and fails gracefully when API is not available', async () => {
      vi.spyOn(mockOcr, 'recognize').mockResolvedValue(
        succeed({ text: `Store\n${TODAY}\n₪100` })
      );
      // Handler without api or apiFactory — ensureApi() returns false
      const noApiHandler = new ReceiptImportHandler({
        ocr: mockOcr as unknown as ReceiptOcrService,
        notifier: mockNotifier as unknown as INotifier,
        telegramNotifier: mockTgNotifier as unknown as TelegramNotifier,
      });
      await noApiHandler.start();
      const result = await noApiHandler.handlePhoto('file-123');
      // showReceiptAndMatch skips findPayeeMatch → showAccountMenu also fails → API not available
      expect(result.success).toBe(false);
      expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
        expect.stringContaining('API not connected')
      );
    });

    it('fails import when API is missing at write time', async () => {
      vi.spyOn(mockOcr, 'recognize').mockResolvedValue(
        succeed({ text: `Store\n${TODAY}\n₪100` })
      );
      await handler.start();
      await handler.handlePhoto('file-123');
      await handler.onAccountSelected('acc-1');
      handler.setApi(undefined as unknown as IReceiptActualApi);
      const result = await handler.onCategorySelected('cat-1');
      expect(result.success).toBe(false);
      expect(mockApi.importTransactions).not.toHaveBeenCalled();
    });
  });

  describe('cancel', () => {
    it('resets state and sends cancellation message', async () => {
      await handler.start();
      const result = await handler.onCancel();
      expect(result.success).toBe(true);
      assertProcedureSuccess(result);
      expect(result.data.status).toBe('cancelled');
      expect(handler.isAwaitingPhoto).toBe(false);
    });
  });

  describe('timeout', () => {
    it('resets state after 2 minutes', async () => {
      await handler.start();
      expect(handler.isAwaitingPhoto).toBe(true);
      await vi.advanceTimersByTimeAsync(120001);
      expect(handler.isAwaitingPhoto).toBe(false);
    });
  });

  describe('onConfirm', () => {
    it('imports with pre-selected account and category', async () => {
      vi.spyOn(mockOcr, 'recognize').mockResolvedValue(
        succeed({ text: `Store\n${TODAY}\n₪50` })
      );
      mockApi.aqlQuery.mockResolvedValue({
        data: [{ account: 'acc-1', category: 'cat-1' }],
      });
      await handler.start();
      await handler.handlePhoto('file-123');
      const result = await handler.onConfirm();
      expect(result.success).toBe(true);
      expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
        expect.stringContaining('Imported')
      );
    });
  });

  describe('onChooseDifferent', () => {
    it('shows full account menu', async () => {
      const result = await handler.onChooseDifferent();
      expect(mockTgNotifier.sendInlineMenu).toHaveBeenCalledWith(
        expect.stringContaining('Select account'),
        expect.any(Array)
      );
      expect(result.success).toBe(true);
    });
  });

  describe('no API', () => {
    it('fails gracefully when API not set for account menu', async () => {
      const noApiHandler = new ReceiptImportHandler({
        ocr: mockOcr,
        notifier: mockNotifier,
        telegramNotifier: mockTgNotifier as unknown as TelegramNotifier,
      });
      const result = await noApiHandler.onAccountSelected('acc-1');
      expect(result.success).toBe(false);
    });

    it('fails gracefully when API not set for category menu', async () => {
      const noApiHandler = new ReceiptImportHandler({
        ocr: mockOcr,
        notifier: mockNotifier,
        telegramNotifier: mockTgNotifier as unknown as TelegramNotifier,
      });
      const result = await noApiHandler.onCategorySelected('cat-1');
      expect(result.success).toBe(false);
    });
  });

  describe('error paths', () => {
    it('handles incomplete state on confirm', async () => {
      const result = await handler.onConfirm();
      expect(result.success).toBe(false);
    });

    it('handles API error during account menu', async () => {
      mockApi.getAccounts.mockRejectedValueOnce(new Error('DB down'));
      const result = await handler.onChooseDifferent();
      expect(result.success).toBe(false);
    });

    it('handles API error during category menu', async () => {
      mockApi.getCategories.mockRejectedValueOnce(new Error('DB down'));
      await handler.onAccountSelected('acc-1');
      expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
        expect.stringContaining('Cannot fetch categories')
      );
    });

    it('imports with Unknown names when API fails during resolve', async () => {
      vi.spyOn(mockOcr, 'recognize').mockResolvedValue(
        succeed({ text: `Store\n${TODAY}\n₪50` })
      );
      mockApi.aqlQuery.mockResolvedValue({ data: [] });
      await handler.start();
      await handler.handlePhoto('file-123');
      await handler.onAccountSelected('acc-1');
      mockApi.getAccounts.mockRejectedValue(new Error('crash'));
      mockApi.getCategories.mockRejectedValue(new Error('crash'));
      const result = await handler.onCategorySelected('cat-1');
      expect(result.success).toBe(true);
      expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
        expect.stringContaining('Unknown')
      );
    });

    it('handles parse failure on empty OCR result', async () => {
      vi.spyOn(mockOcr, 'recognize').mockResolvedValue(
        succeed({ text: '' })
      );
      await handler.start();
      const result = await handler.handlePhoto('file-123');
      expect(result.success).toBe(false);
    });
  });

  describe('findPayeeMatch error path', () => {
    it('returns false when API query throws', async () => {
      mockApi.aqlQuery.mockRejectedValue(new Error('DB crash'));
      vi.spyOn(mockOcr, 'recognize').mockResolvedValue(
        succeed({ text: `Store\n${TODAY}\n₪50` })
      );
      await handler.start();
      await handler.handlePhoto('file-123');
      // Should show account menu (no smart match) rather than crash
      expect(mockTgNotifier.sendInlineMenu).toHaveBeenCalledWith(
        expect.stringContaining('Select account'),
        expect.any(Array)
      );
    });
  });

  describe('executeImport error path', () => {
    it('handles error during doImport (resolveName fails)', async () => {
      vi.spyOn(mockOcr, 'recognize').mockResolvedValue(
        succeed({ text: `Store\n${TODAY}\n₪50` })
      );
      mockApi.aqlQuery.mockResolvedValue({ data: [] });
      await handler.start();
      await handler.handlePhoto('file-123');
      await handler.onAccountSelected('acc-1');
      mockApi.getAccounts.mockRejectedValue(new Error('network'));
      mockApi.getCategories.mockRejectedValue(new Error('network'));
      const result = await handler.onCategorySelected('cat-1');
      expect(result.success).toBe(true);
    });

    it('catches thrown error in executeImport and returns fail', async () => {
      vi.spyOn(mockOcr, 'recognize').mockResolvedValue(
        succeed({ text: `Store\n${TODAY}\n₪50` })
      );
      mockApi.aqlQuery.mockResolvedValue({ data: [] });
      await handler.start();
      await handler.handlePhoto('file-123');
      await handler.onAccountSelected('acc-1');
      // Make getLogger().info throw to trigger the catch in executeImport's doImport
      const originalImpl = mockLogger.info.getMockImplementation();
      mockLogger.info.mockImplementation(() => { throw new Error('logger crashed'); });
      const result = await handler.onCategorySelected('cat-1');
      // Restore the mock to avoid polluting subsequent tests
      if (originalImpl) mockLogger.info.mockImplementation(originalImpl);
      else mockLogger.info.mockImplementation(() => {});
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.message).toContain('import failed');
      }
    });

  });

  describe('reply catch path', () => {
    it('continues normally when sendMessage throws in reply', async () => {
      // Handler starts in idle phase, so handlePhoto will hit the
      // "not awaiting_photo" branch which calls reply(). Making sendMessage
      // throw exercises the catch block at line 386.
      mockNotifier.sendMessage.mockRejectedValue(new Error('network down'));
      const result = await handler.handlePhoto('file-123');
      // The reply catch returns succeed({ status: 'reply-failed' }) but the caller
      // proceeds normally; the outer method still returns its own result
      expect(result.success).toBe(true);
      assertProcedureSuccess(result);
      expect(result.data.status).toBe('unexpected-photo');
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('network down'));
    });
  });

  describe('setApi', () => {
    it('enables API-dependent features after construction', async () => {
      const noApiHandler = new ReceiptImportHandler({
        ocr: mockOcr,
        notifier: mockNotifier,
        telegramNotifier: mockTgNotifier as unknown as TelegramNotifier,
      });
      noApiHandler.setApi(mockApi);
      const result = await noApiHandler.onChooseDifferent();
      expect(result.success).toBe(true);
    });
  });

  describe('extractFields defaults', () => {
    it('rejects import when receipt has no date or amount', async () => {
      vi.spyOn(mockOcr, 'recognize').mockResolvedValue(
        succeed({ text: 'Random text\nwith no parseable data' })
      );
      mockApi.aqlQuery.mockResolvedValue({ data: [] });
      await handler.start();
      await handler.handlePhoto('file-123');
      await handler.onAccountSelected('acc-1');
      const result = await handler.onCategorySelected('cat-1');
      expect(result.success).toBe(false);
      expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
        expect.stringContaining('Missing date or amount')
      );
    });

    it('warns when the missing-fields reply cannot be sent', async () => {
      vi.spyOn(mockOcr, 'recognize').mockResolvedValue(
        succeed({ text: 'Random text\nwith no parseable data' })
      );
      mockApi.aqlQuery.mockResolvedValue({ data: [] });
      await handler.start();
      await handler.handlePhoto('file-123');
      await handler.onAccountSelected('acc-1');
      mockNotifier.sendMessage.mockRejectedValue(new Error('send failed'));

      await handler.onCategorySelected('cat-1');

      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('send failed'));
    });
  });

  describe('resolveName edge cases', () => {
    it('fails import when API is removed before write', async () => {
      vi.spyOn(mockOcr, 'recognize').mockResolvedValue(
        succeed({ text: `Store\n${TODAY}\n₪50` })
      );
      mockApi.aqlQuery.mockResolvedValue({ data: [] });
      await handler.start();
      await handler.handlePhoto('file-123');
      await handler.onAccountSelected('acc-1');
      handler.setApi(undefined as unknown as IReceiptActualApi);
      const result = await handler.onCategorySelected('cat-1');
      // writeToActualBudget returns fail when API is missing
      expect(result.success).toBe(false);
      expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
        expect.stringContaining('API not connected')
      );
    });

    it('returns Unknown when account ID not found in list', async () => {
      vi.spyOn(mockOcr, 'recognize').mockResolvedValue(
        succeed({ text: `Store\n${TODAY}\n₪50` })
      );
      mockApi.aqlQuery.mockResolvedValue({ data: [] });
      await handler.start();
      await handler.handlePhoto('file-123');
      await handler.onAccountSelected('nonexistent-acc');
      const result = await handler.onCategorySelected('nonexistent-cat');
      expect(result.success).toBe(true);
      // The names won't be found, so resolveName returns 'Unknown'
      expect(mockNotifier.sendMessage).toHaveBeenCalledWith(
        expect.stringContaining('Unknown')
      );
    });
  });

  describe('timeout edge cases', () => {
    it('timeout callback is no-op when state is already idle', async () => {
      await handler.start();
      expect(handler.isAwaitingPhoto).toBe(true);
      // Cancel to reset to idle BEFORE the timeout fires
      await handler.onCancel();
      expect(handler.isAwaitingPhoto).toBe(false);
      // Now advance timers past timeout — the callback fires but state is already idle
      await vi.advanceTimersByTimeAsync(120001);
      // Handler should still be in idle state
      expect(handler.isAwaitingPhoto).toBe(false);
    });
  });
});
