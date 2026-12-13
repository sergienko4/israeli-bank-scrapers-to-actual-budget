import { describe, it, expect, vi, beforeEach } from 'vitest';
import TelegramNotifier from '../../../src/Services/Notifications/TelegramNotifier.js';
import TELEGRAM_NOTIFIER_FACTORY from '../../../src/Services/Notifications/TelegramNotifierFactory.js';
import type { ITelegramConfig } from '../../../src/Types/Index.js';
import type { IImportSummary } from '../../../src/Services/MetricsService.js';
import {
  assertProcedureSuccess, fakeImportSummary, fakeAccountMetrics, fakeBankMetrics,
} from '../../helpers/factories.js';

/** Group member allowed to answer 2FA prompts in the `-100` test group. */
const MEMBER = { id: 777_000, is_bot: false };

const pinnedAccount = fakeAccountMetrics({
  accountNumber: '0152228812',
  balance: 16242.97,
  currency: 'ILS',
  newTransactions: [
    { date: '2026-02-14', description: 'Transfer from account', amount: 1000 },
    { date: '2026-02-14', description: 'Amex charge', amount: -66211 },
  ],
  existingTransactions: [],
});

const pinnedBank = fakeBankMetrics({
  bankName: 'discount',
  startTime: 0, endTime: 5000, duration: 5000,
  status: 'success',
  transactionsImported: 2, transactionsSkipped: 0,
  reconciliationStatus: 'skipped',
  accounts: [pinnedAccount],
});

const summaryWithTxns = fakeImportSummary({
  totalTransactions: 2, totalDuplicates: 0,
  totalDuration: 5000, averageDuration: 5000,
  successRate: 100,
  banks: [pinnedBank],
});

const failedSummary = fakeImportSummary({
  totalBanks: 2, successfulBanks: 1, failedBanks: 1,
  totalTransactions: 2, totalDuplicates: 0,
  totalDuration: 8000, averageDuration: 4000, successRate: 50,
  banks: [
    fakeBankMetrics({
      bankName: 'discount', startTime: 0, endTime: 5000, duration: 5000,
      status: 'success', transactionsImported: 2, transactionsSkipped: 0, accounts: [],
    }),
    fakeBankMetrics({
      bankName: 'leumi', startTime: 0, endTime: 3000, duration: 3000,
      status: 'failure', error: 'AuthenticationError',
      transactionsImported: 0, transactionsSkipped: 0, accounts: [],
    }),
  ],
});

function getText(fetchMock: any): string {
  return JSON.parse(fetchMock.mock.calls[0][1].body).text;
}

describe('TelegramNotifier', () => {
  let fetchMock: any;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue({ ok: true, text: vi.fn() });
    vi.stubGlobal('fetch', fetchMock);
  });

  /**
   * Creates a TelegramNotifier with default bot credentials.
   * @param options - optional config overrides merged with defaults
   * @param maxTransactions - optional max transactions per account
   * @returns configured TelegramNotifier instance
   */
  function createNotifier(
    options?: Partial<ITelegramConfig>,
    maxTransactions?: number,
  ): TelegramNotifier {
    const config: ITelegramConfig = {
      botToken: '123:ABC', chatId: '-100', allowedUserIds: [MEMBER.id], ...options,
    };
    return new TelegramNotifier(config, maxTransactions);
  }

  /**
   * Builds an IImportSummary with overridden account properties.
   * @param overrides - properties to spread into the first account
   * @returns IImportSummary with the modified account
   */
  function withAccountOverrides(overrides: Partial<typeof pinnedAccount>): IImportSummary {
    return fakeImportSummary({
      ...summaryWithTxns,
      banks: [fakeBankMetrics({
        ...pinnedBank,
        accounts: [fakeAccountMetrics({ ...pinnedAccount, ...overrides })],
      })],
    });
  }

  /**
   * Asserts that an HTML tag has equal opening and closing counts.
   * @param text - the HTML string to validate
   * @param tag - the tag name to check (must be 'b', 'i', 'code', 'strong', or 'em')
   */
  function expectBalancedTags(text: string, tag: 'b' | 'i' | 'code' | 'strong' | 'em'): void {
    const openTag = `<${tag}>`;
    const closeTag = `</${tag}>`;
    const opens = text.split(openTag).length - 1;
    const closes = text.split(closeTag).length - 1;
    expect(closes).toBe(opens);
  }

  describe('API integration', () => {
    it('calls Telegram API with correct URL and headers', async () => {
      const notifier = createNotifier();
      await notifier.sendSummary(fakeImportSummary());

      const [url, options] = fetchMock.mock.calls[0];
      expect(url).toBe('https://api.telegram.org/bot123:ABC/sendMessage');
      expect(options.method).toBe('POST');
      expect(JSON.parse(options.body).chat_id).toBe('-100');
      expect(JSON.parse(options.body).parse_mode).toBe('HTML');
    });

    it('throws on API error', async () => {
      fetchMock.mockResolvedValue({ ok: false, status: 401, text: vi.fn().mockResolvedValue('Unauthorized') });
      const notifier = createNotifier();
      await expect(notifier.sendSummary(fakeImportSummary())).rejects.toThrow('Telegram API error 401');
    });
  });

  describe('sendError', () => {
    it('sends formatted error', async () => {
      const notifier = createNotifier();
      await notifier.sendError('Connection failed');
      expect(getText(fetchMock)).toContain('Import Failed');
      expect(getText(fetchMock)).toContain('Connection failed');
    });

    it('escapes HTML', async () => {
      const notifier = createNotifier();
      await notifier.sendError('<script>xss</script>');
      expect(getText(fetchMock)).toContain('&lt;script&gt;');
    });
  });

  describe('format: summary (default)', () => {
    it('uses summary format when no messageFormat set', async () => {
      const notifier = createNotifier();
      await notifier.sendSummary(summaryWithTxns);
      const text = getText(fetchMock);
      expect(text).toContain('Import Summary');
      expect(text).toContain('Transactions: 2 imported');
      expect(text).toContain('discount');
      expect(text).not.toContain('0152228812'); // No account details in summary
    });

    it('bank with duration 0 shows no duration suffix', async () => {
      const notifier = createNotifier();
      const noDurSummary = { ...summaryWithTxns, banks: [{ ...summaryWithTxns.banks[0], duration: 0 }] };
      await notifier.sendSummary(noDurSummary);
      expect(getText(fetchMock)).toContain('discount');
    });

    it('shows warning icon on failures', async () => {
      const notifier = createNotifier();
      await notifier.sendSummary(failedSummary);
      expect(getText(fetchMock)).toContain('⚠️');
      expect(getText(fetchMock)).toContain('AuthenticationError');
    });

    it('handles summary with no banks (empty banks array)', async () => {
      const notifier = createNotifier();
      const emptySummary = { ...summaryWithTxns, banks: [] };
      await notifier.sendSummary(emptySummary);
      const text = getText(fetchMock);
      expect(text).toContain('Import Summary');
      expect(text).not.toContain('discount');
    });

    it('falls back to summary format for unknown messageFormat', async () => {
      const notifier = createNotifier({ messageFormat: 'bogus' as never });
      await notifier.sendSummary(summaryWithTxns);
      expect(getText(fetchMock)).toContain('Import Summary');
    });
  });

  describe('format: compact', () => {
    it('shows transaction details with amounts', async () => {
      const notifier = createNotifier({ messageFormat: 'compact' });
      await notifier.sendSummary(summaryWithTxns);
      const text = getText(fetchMock);
      expect(text).toContain('0152228812');
      expect(text).toContain('Transfer from account');
      expect(text).toContain('+10.00');
      expect(text).toContain('-662.11');
      expect(text).toContain('Balance matched');
    });

    it('shows balance', async () => {
      const notifier = createNotifier({ messageFormat: 'compact' });
      await notifier.sendSummary(summaryWithTxns);
      expect(getText(fetchMock)).toContain('16,242.97');
    });
  });

  describe('format: ledger', () => {
    it('uses monospace code block', async () => {
      const notifier = createNotifier({ messageFormat: 'ledger' });
      await notifier.sendSummary(summaryWithTxns);
      const text = getText(fetchMock);
      expect(text).toContain('<code>');
      expect(text).toContain('</code>');
      expect(text).toContain('Transfer from acco');
      expect(text).toContain('+10.00');
    });

    it('truncates long descriptions', async () => {
      const notifier = createNotifier({ messageFormat: 'ledger' });
      const longSummary = withAccountOverrides({
        newTransactions: [
          { date: '2026-02-14', description: 'Very long transaction description that exceeds limit', amount: 1000 }
        ],
        existingTransactions: [],
      });
      await notifier.sendSummary(longSummary);
      expect(getText(fetchMock)).toContain('..');
    });
  });

  describe('format: emoji', () => {
    it('uses deposit/payment icons', async () => {
      const notifier = createNotifier({ messageFormat: 'emoji' });
      await notifier.sendSummary(summaryWithTxns);
      const text = getText(fetchMock);
      expect(text).toContain('📥'); // deposit
      expect(text).toContain('📤'); // payment
      expect(text).toContain('💳');
      expect(text).toContain('💰');
    });

    it('shows balance with currency', async () => {
      const notifier = createNotifier({ messageFormat: 'emoji' });
      await notifier.sendSummary(summaryWithTxns);
      expect(getText(fetchMock)).toContain('16,242.97 ILS');
    });
  });

  describe('all formats handle failures', () => {
    for (const fmt of ['summary', 'compact', 'ledger', 'emoji'] as const) {
      it(`${fmt} format shows errors`, async () => {
        const notifier = createNotifier({ messageFormat: fmt });
        await notifier.sendSummary(failedSummary);
        const text = getText(fetchMock);
        expect(text).toContain('AuthenticationError');
      });
    }
  });

  describe('maxTransactions', () => {
    it('defaults to 5 transactions per account', async () => {
      const notifier = createNotifier({ messageFormat: 'compact' });
      const txns = Array.from({ length: 10 }, (_, i) => ({
        date: '2026-02-14', description: `Txn ${i + 1}`, amount: -(i + 1) * 100
      }));
      const summary = withAccountOverrides({ newTransactions: txns, existingTransactions: [] });
      await notifier.sendSummary(summary);
      const text = getText(fetchMock);
      expect(text).toContain('Txn 5');
      expect(text).not.toContain('Txn 6');
    });

    it('treats a null maxTransactions in config as unset', async () => {
      const telegram: ITelegramConfig = {
        botToken: '123:ABC', chatId: '-100', allowedUserIds: [MEMBER.id], messageFormat: 'compact',
      };
      const notifier = TELEGRAM_NOTIFIER_FACTORY.create({ enabled: true, telegram, maxTransactions: null });
      const txns = Array.from({ length: 10 }, (_, i) => ({
        date: '2026-02-14', description: `Txn ${i + 1}`, amount: -(i + 1) * 100
      }));
      const summary = withAccountOverrides({ newTransactions: txns, existingTransactions: [] });
      await notifier.sendSummary(summary);
      const text = getText(fetchMock);
      expect(text).toContain('Txn 5');
      expect(text).not.toContain('Txn 6');
    });

    it('applies a maxTransactions set in config', async () => {
      const telegram: ITelegramConfig = {
        botToken: '123:ABC', chatId: '-100', allowedUserIds: [MEMBER.id], messageFormat: 'compact',
      };
      const notifier = TELEGRAM_NOTIFIER_FACTORY.create({ enabled: true, telegram, maxTransactions: 3 });
      const txns = Array.from({ length: 10 }, (_, i) => ({
        date: '2026-02-14', description: `Txn ${i + 1}`, amount: -(i + 1) * 100
      }));
      const summary = withAccountOverrides({ newTransactions: txns, existingTransactions: [] });
      await notifier.sendSummary(summary);
      const text = getText(fetchMock);
      expect(text).toContain('Txn 3');
      expect(text).not.toContain('Txn 4');
    });

    it('respects custom maxTransactions value', async () => {
      const notifier = createNotifier({ messageFormat: 'compact' }, 3);
      const txns = Array.from({ length: 10 }, (_, i) => ({
        date: '2026-02-14', description: `Txn ${i + 1}`, amount: -(i + 1) * 100
      }));
      const summary = withAccountOverrides({ newTransactions: txns, existingTransactions: [] });
      await notifier.sendSummary(summary);
      const text = getText(fetchMock);
      expect(text).toContain('Txn 3');
      expect(text).not.toContain('Txn 4');
    });

    it('clamps to 25 maximum', async () => {
      const notifier = createNotifier({ messageFormat: 'compact' }, 50);
      const txns = Array.from({ length: 30 }, (_, i) => ({
        date: '2026-02-14', description: `Txn ${i + 1}`, amount: -(i + 1) * 100
      }));
      const summary = withAccountOverrides({ newTransactions: txns, existingTransactions: [] });
      await notifier.sendSummary(summary);
      const text = getText(fetchMock);
      expect(text).toContain('Txn 25');
      expect(text).not.toContain('Txn 26');
    });
  });

  describe('truncation with HTML tags', () => {
    function buildLongSummary(accountCount: number): IImportSummary {
      const txns = Array.from({ length: 25 }, (_, i) => ({
        date: '2026-02-14', description: `Transaction number ${i + 1} with long details here`, amount: -(i + 1) * 100
      }));
      const accounts = Array.from({ length: accountCount }, (_, i) => ({
        ...summaryWithTxns.banks[0].accounts[0], accountNumber: `account-${i}`, newTransactions: txns, existingTransactions: []
      }));
      return {
        ...summaryWithTxns,
        banks: [{ ...summaryWithTxns.banks[0], accounts }]
      };
    }

    it('short message is not truncated', async () => {
      const notifier = createNotifier({ messageFormat: 'ledger' });
      await notifier.sendSummary(summaryWithTxns);
      expect(getText(fetchMock)).not.toContain('truncated');
    });

    it('ledger: closes unclosed <code> tag after truncation', async () => {
      const notifier = createNotifier({ messageFormat: 'ledger' }, 25);
      await notifier.sendSummary(buildLongSummary(5));
      const text = getText(fetchMock);
      expect(text).toContain('(truncated)');
      expect(text.length).toBeLessThanOrEqual(4096);
      expectBalancedTags(text, 'code');
    });

    it('compact: closes unclosed <b> tag after truncation', async () => {
      const notifier = createNotifier({ messageFormat: 'compact' }, 25);
      await notifier.sendSummary(buildLongSummary(5));
      const text = getText(fetchMock);
      expect(text).toContain('(truncated)');
      expect(text.length).toBeLessThanOrEqual(4096);
      expectBalancedTags(text, 'b');
    });

    it('emoji: closes tags after truncation', async () => {
      const notifier = createNotifier({ messageFormat: 'emoji' }, 25);
      await notifier.sendSummary(buildLongSummary(5));
      const text = getText(fetchMock);
      expect(text).toContain('(truncated)');
      expect(text.length).toBeLessThanOrEqual(4096);
      expectBalancedTags(text, 'b');
    });

    it('no partial HTML tags at cut point', async () => {
      const notifier = createNotifier({ messageFormat: 'ledger' }, 25);
      await notifier.sendSummary(buildLongSummary(5));
      const text = getText(fetchMock);
      // No unclosed < without matching >
      const lastOpen = text.lastIndexOf('<');
      const lastClose = text.lastIndexOf('>');
      expect(lastClose).toBeGreaterThanOrEqual(lastOpen);
    });

    it('summary format truncates without HTML issues', async () => {
      const notifier = createNotifier({ messageFormat: 'summary' });
      const longSummary = buildLongSummary(200);
      longSummary.banks = Array.from({ length: 50 }, (_, i) => ({
        ...summaryWithTxns.banks[0], bankName: `bank-${i}`
      }));
      await notifier.sendSummary(longSummary);
      const text = getText(fetchMock);
      if (text.includes('truncated')) {
        expectBalancedTags(text, 'b');
      }
    });
  });

  describe('bank name HTML escaping', () => {
    const specialCharSummary: IImportSummary = {
      ...summaryWithTxns,
      banks: [{
        ...summaryWithTxns.banks[0],
        bankName: 'Bank <Test> & "Co"',
      }]
    };

    for (const fmt of ['summary', 'compact', 'ledger', 'emoji'] as const) {
      it(`${fmt}: escapes special chars in bank name`, async () => {
        const notifier = createNotifier({ messageFormat: fmt });
        await notifier.sendSummary(specialCharSummary);
        const text = getText(fetchMock);
        expect(text).not.toContain('<Test>');
        expect(text).not.toContain('& "');
        expect(text).toContain('&lt;Test&gt;');
        expect(text).toContain('&amp;');
      });
    }
  });

  describe('accountName display', () => {
    const namedAccountSummary = withAccountOverrides({ accountName: 'Savings Account' });

    for (const fmt of ['compact', 'ledger', 'emoji'] as const) {
      it(`${fmt}: shows accountName instead of accountNumber`, async () => {
        const notifier = createNotifier({ messageFormat: fmt });
        await notifier.sendSummary(namedAccountSummary);
        const text = getText(fetchMock);
        expect(text).toContain('Savings Account');
        expect(text).not.toContain('0152228812');
      });

      it(`${fmt}: falls back to accountNumber when accountName is absent`, async () => {
        const notifier = createNotifier({ messageFormat: fmt });
        await notifier.sendSummary(summaryWithTxns);
        expect(getText(fetchMock)).toContain('0152228812');
      });
    }

    it('accountName is HTML-escaped', async () => {
      const notifier = createNotifier({ messageFormat: 'compact' });
      const specialSummary = withAccountOverrides({ accountName: 'Savings & <Main>' });
      await notifier.sendSummary(specialSummary);
      const text = getText(fetchMock);
      expect(text).not.toContain('<Main>');
      expect(text).toContain('&amp;');
      expect(text).toContain('&lt;Main&gt;');
    });
  });

  describe('sendMessage', () => {
    it('delivers text directly', async () => {
      const notifier = createNotifier();
      await notifier.sendMessage('Hello World');
      expect(getText(fetchMock)).toBe('Hello World');
    });
  });

  describe('showTransactions modes', () => {
    it("none: hides all transactions", async () => {
      const notifier = createNotifier({ messageFormat: 'compact', showTransactions: 'none' });
      await notifier.sendSummary(summaryWithTxns);
      const text = getText(fetchMock);
      expect(text).not.toContain('Transfer from account');
      expect(text).not.toContain('Amex charge');
    });

    it("all: includes existing transactions alongside new ones", async () => {
      const notifier = createNotifier({ messageFormat: 'compact', showTransactions: 'all' });
      const summary = withAccountOverrides({
        existingTransactions: [{ date: '2026-01-01', description: 'Old charge', amount: 500 }],
      });
      await notifier.sendSummary(summary);
      expect(getText(fetchMock)).toContain('Old charge');
    });
  });

  describe('reconciliationStatus', () => {
    it("created: shows + prefix for positive reconciliation amount", async () => {
      const notifier = createNotifier({ messageFormat: 'compact' });
      const summary = {
        ...summaryWithTxns,
        banks: [{ ...summaryWithTxns.banks[0], reconciliationStatus: 'created' as const, reconciliationAmount: 5000 }]
      };
      await notifier.sendSummary(summary);
      expect(getText(fetchMock)).toContain('Reconciled: +50.00 ILS');
    });

    it("created: shows no prefix for negative reconciliation amount", async () => {
      const notifier = createNotifier({ messageFormat: 'compact' });
      const summary = {
        ...summaryWithTxns,
        banks: [{ ...summaryWithTxns.banks[0], reconciliationStatus: 'created' as const, reconciliationAmount: -3000 }]
      };
      await notifier.sendSummary(summary);
      expect(getText(fetchMock)).toContain('Reconciled: -30.00 ILS');
    });

    it("already-reconciled: shows 'Already reconciled'", async () => {
      const notifier = createNotifier({ messageFormat: 'compact' });
      const summary = {
        ...summaryWithTxns,
        banks: [{ ...summaryWithTxns.banks[0], reconciliationStatus: 'already-reconciled' as const }]
      };
      await notifier.sendSummary(summary);
      expect(getText(fetchMock)).toContain('Already reconciled');
    });
  });

  describe('account without balance', () => {
    const noBalanceSummary = withAccountOverrides({ balance: undefined, currency: undefined });

    it('compact: omits balance line when balance is undefined', async () => {
      const notifier = createNotifier({ messageFormat: 'compact' });
      await notifier.sendSummary(noBalanceSummary);
      expect(getText(fetchMock)).not.toContain('💰');
    });

    it('ledger: omits balance line when balance is undefined', async () => {
      const notifier = createNotifier({ messageFormat: 'ledger' });
      await notifier.sendSummary(noBalanceSummary);
      expect(getText(fetchMock)).not.toContain('💰');
    });

    it('emoji: omits balance line when balance is undefined', async () => {
      const notifier = createNotifier({ messageFormat: 'emoji' });
      await notifier.sendSummary(noBalanceSummary);
      expect(getText(fetchMock)).not.toContain('💰');
    });
  });

  describe('bank with empty accounts', () => {
    const emptyAccountsSummary = {
      ...summaryWithTxns,
      banks: [{ ...summaryWithTxns.banks[0], accounts: [] }],
    };

    for (const fmt of ['ledger', 'emoji', 'compact'] as const) {
      it(`${fmt}: handles bank where accounts is empty`, async () => {
        const notifier = createNotifier({ messageFormat: fmt });
        await notifier.sendSummary(emptyAccountsSummary);
        expect(getText(fetchMock)).toContain('Import Summary');
      });
    }

    it('ledger: showTransactions none produces no code block', async () => {
      const notifier = createNotifier({ messageFormat: 'ledger', showTransactions: 'none' });
      await notifier.sendSummary(summaryWithTxns);
      expect(getText(fetchMock)).not.toContain('<code>');
    });
  });

  describe('emoji format with duplicates and missing currency', () => {
    it('shows dup count when totalDuplicates > 0', async () => {
      const notifier = createNotifier({ messageFormat: 'emoji' });
      const dupSummary = { ...summaryWithTxns, totalDuplicates: 3 };
      await notifier.sendSummary(dupSummary);
      expect(getText(fetchMock)).toContain('3 dup');
    });

    it('shows ILS when account currency is undefined', async () => {
      const notifier = createNotifier({ messageFormat: 'emoji' });
      const noCurrencySummary = withAccountOverrides({ currency: undefined });
      await notifier.sendSummary(noCurrencySummary);
      expect(getText(fetchMock)).toContain('ILS');
    });

    it('compact: shows ILS when account currency is undefined', async () => {
      const notifier = createNotifier({ messageFormat: 'compact' });
      const noCurrencySummary = withAccountOverrides({ currency: undefined });
      await notifier.sendSummary(noCurrencySummary);
      expect(getText(fetchMock)).toContain('ILS');
    });
  });

  describe('waitForReply', () => {
    it('returns matching reply message from poll', async () => {
      const notifier = createNotifier();
      const futureTime = Math.floor(Date.now() / 1000) + 100;
      let callCount = 0;
      fetchMock.mockImplementation(() => {
        callCount++;
        if (callCount === 1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, result: [] }) });
        if (callCount === 2) return Promise.resolve({ ok: true, text: vi.fn() });
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ ok: true, result: [{ update_id: 1, message: { chat: { id: -100 }, from: MEMBER, text: '654321', date: futureTime } }] })
        });
      });
      const result = await notifier.waitForReply('Enter OTP:', 5000);
      expect(result).toBe('654321');
    });

    it('throws timeout when no reply received within timeout', async () => {
      const notifier = createNotifier();
      let callCount = 0;
      fetchMock.mockImplementation(() => {
        callCount++;
        if (callCount === 1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, result: [] }) });
        if (callCount === 2) return Promise.resolve({ ok: true, text: vi.fn() });
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, result: [] }) });
      });
      await expect(notifier.waitForReply('Enter OTP:', 50)).rejects.toThrow('2FA reply wait timed out');
    });

    it('ignores reply with date before prompt was sent', async () => {
      const notifier = createNotifier();
      let callCount = 0;
      fetchMock.mockImplementation(() => {
        callCount++;
        if (callCount === 1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, result: [] }) });
        if (callCount === 2) return Promise.resolve({ ok: true, text: vi.fn() });
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ ok: true, result: [{ update_id: 1, message: { chat: { id: -100 }, from: MEMBER, text: '111111', date: 0 } }] })
        });
      });
      await expect(notifier.waitForReply('Enter OTP:', 50)).rejects.toThrow('2FA reply wait timed out');
    });

    it('ignores command messages starting with /', async () => {
      const notifier = createNotifier();
      const futureTime = Math.floor(Date.now() / 1000) + 100;
      let callCount = 0;
      fetchMock.mockImplementation(() => {
        callCount++;
        if (callCount === 1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, result: [] }) });
        if (callCount === 2) return Promise.resolve({ ok: true, text: vi.fn() });
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ ok: true, result: [{ update_id: 1, message: { chat: { id: -100 }, from: MEMBER, text: '/scan', date: futureTime } }] })
        });
      });
      await expect(notifier.waitForReply('Enter OTP:', 50)).rejects.toThrow('2FA reply wait timed out');
    });

    it('ignores messages from wrong chatId', async () => {
      const notifier = createNotifier();
      const futureTime = Math.floor(Date.now() / 1000) + 100;
      let callCount = 0;
      fetchMock.mockImplementation(() => {
        callCount++;
        if (callCount === 1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, result: [] }) });
        if (callCount === 2) return Promise.resolve({ ok: true, text: vi.fn() });
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ ok: true, result: [{ update_id: 1, message: { chat: { id: -999 }, from: MEMBER, text: '123456', date: futureTime } }] })
        });
      });
      await expect(notifier.waitForReply('Enter OTP:', 50)).rejects.toThrow('2FA reply wait timed out');
    });

    /**
     * Serves the offset probe and the prompt, then answers every poll with one reply.
     * @param message - The Telegram message delivered as the reply.
     */
    function deliverReply(message: Record<string, unknown>): void {
      let callCount = 0;
      fetchMock.mockImplementation(() => {
        callCount++;
        if (callCount === 1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, result: [] }) });
        if (callCount === 2) return Promise.resolve({ ok: true, text: vi.fn() });
        return Promise.resolve({
          ok: true, json: () => Promise.resolve({ ok: true, result: [{ update_id: 1, message }] }),
        });
      });
    }

    it('ignores an OTP reply from a group member who is not in allowedUserIds', async () => {
      const notifier = createNotifier();
      const futureTime = Math.floor(Date.now() / 1000) + 100;
      deliverReply({
        chat: { id: -100 }, from: { id: 4_242, is_bot: false }, text: '654321', date: futureTime,
      });

      await expect(notifier.waitForReply('Enter OTP:', 50)).rejects.toThrow('2FA reply wait timed out');
    });

    it('sends no hint when a group member who is not in allowedUserIds writes text', async () => {
      const notifier = createNotifier();
      const futureTime = Math.floor(Date.now() / 1000) + 100;
      deliverReply({
        chat: { id: -100 }, from: { id: 4_242, is_bot: false }, text: 'hello', date: futureTime,
      });

      await expect(notifier.waitForReply('Enter OTP:', 50)).rejects.toThrow('2FA reply wait timed out');
      const bodies: string[] = fetchMock.mock.calls.map(
        ([, init]: [string, { body?: string } | undefined]) => init?.body ?? '',
      );
      expect(bodies.some((body) => body.includes('numeric OTP'))).toBe(false);
    });

    it('accepts the owner\'s OTP reply in a private chat without allowedUserIds', async () => {
      const notifier = createNotifier({ chatId: '555', allowedUserIds: undefined });
      const futureTime = Math.floor(Date.now() / 1000) + 100;
      deliverReply({
        chat: { id: 555 }, from: { id: 555, is_bot: false }, text: '654321', date: futureTime,
      });

      await expect(notifier.waitForReply('Enter OTP:', 5000)).resolves.toBe('654321');
    });

    it('uses latest offset from getLatestOffset when prior updates exist', async () => {
      const notifier = createNotifier();
      const futureTime = Math.floor(Date.now() / 1000) + 100;
      let callCount = 0;
      fetchMock.mockImplementation(() => {
        callCount++;
        if (callCount === 1) return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ ok: true, result: [{ update_id: 50 }] })
        });
        if (callCount === 2) return Promise.resolve({ ok: true, text: vi.fn() });
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ ok: true, result: [{ update_id: 51, message: { chat: { id: -100 }, from: MEMBER, text: '999888', date: futureTime } }] })
        });
      });
      const result = await notifier.waitForReply('Enter OTP:', 5000);
      expect(result).toBe('999888');
    });

    it('ignores non-OTP text and sends a hint, then accepts the valid code', async () => {
      const notifier = createNotifier();
      const futureTime = Math.floor(Date.now() / 1000) + 100;
      let callCount = 0;
      fetchMock.mockImplementation(() => {
        callCount++;
        if (callCount === 1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, result: [] }) });
        if (callCount === 2) return Promise.resolve({ ok: true, text: vi.fn() }); // send prompt
        if (callCount === 3) return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ ok: true, result: [{ update_id: 1, message: { chat: { id: -100 }, from: MEMBER, text: 'wait a moment', date: futureTime } }] })
        });
        if (callCount === 4) return Promise.resolve({ ok: true, text: vi.fn() }); // send hint
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ ok: true, result: [{ update_id: 2, message: { chat: { id: -100 }, from: MEMBER, text: '187226', date: futureTime } }] })
        });
      });
      const result = await notifier.waitForReply('Enter OTP:', 5000);
      expect(result).toBe('187226');
      const hintBody = JSON.parse(fetchMock.mock.calls[3][1].body).text;
      expect(hintBody).toContain('numeric OTP');
    });

    it('accepts OTP code containing spaces or surrounding text', async () => {
      const notifier = createNotifier();
      const futureTime = Math.floor(Date.now() / 1000) + 100;
      let callCount = 0;
      fetchMock.mockImplementation(() => {
        callCount++;
        if (callCount === 1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, result: [] }) });
        if (callCount === 2) return Promise.resolve({ ok: true, text: vi.fn() });
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ ok: true, result: [{ update_id: 1, message: { chat: { id: -100 }, from: MEMBER, text: 'Code: 654321', date: futureTime } }] })
        });
      });
      const result = await notifier.waitForReply('Enter OTP:', 5000);
      expect(result).toBe('Code: 654321');
    });

    it('continues polling when pollUpdates response is not ok', async () => {
      const notifier = createNotifier();
      let callCount = 0;
      fetchMock.mockImplementation(() => {
        callCount++;
        if (callCount === 1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, result: [] }) });
        if (callCount === 2) return Promise.resolve({ ok: true, text: vi.fn() });
        return Promise.resolve({ ok: false });
      });
      await expect(notifier.waitForReply('Enter OTP:', 50)).rejects.toThrow('2FA reply wait timed out');
    });

    it('backs off between polls and stops polling once the deadline passes', async () => {
      vi.useFakeTimers();
      try {
        const notifier = createNotifier();
        fetchMock.mockImplementation(() =>
          Promise.resolve({ ok: true, text: vi.fn(), json: () => Promise.resolve({ ok: true, result: [] }) }));

        const waiting = notifier.waitForReply('Enter OTP:', 3000);
        const outcome = expect(waiting).rejects.toThrow('2FA reply wait timed out');
        await vi.advanceTimersByTimeAsync(1999);
        const pollsBeforeBackoffEnds = fetchMock.mock.calls.length;
        await vi.advanceTimersByTimeAsync(2001);
        await outcome;

        // 1 getLatestOffset + 1 prompt + polls at t=0 and t=2000; none after t=4000 > deadline
        expect({ pollsBeforeBackoffEnds, total: fetchMock.mock.calls.length })
          .toEqual({ pollsBeforeBackoffEnds: 3, total: 4 });
      } finally {
        vi.useRealTimers();
      }
    });

    it('confirms the OTP update offset before returning', async () => {
      const notifier = createNotifier();
      const futureTime = Math.floor(Date.now() / 1000) + 100;
      let callCount = 0;
      fetchMock.mockImplementation(() => {
        callCount++;
        // 1: getLatestOffset
        if (callCount === 1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, result: [] }) });
        // 2: send prompt
        if (callCount === 2) return Promise.resolve({ ok: true, text: vi.fn() });
        // 3: poll → OTP reply at update_id=51
        if (callCount === 3) return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ ok: true, result: [{ update_id: 51, message: { chat: { id: -100 }, from: MEMBER, text: '123456', date: futureTime } }] }),
        });
        // 4: confirmOffset call (offset=52)
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, result: [] }) });
      });
      await notifier.waitForReply('Enter OTP:', 5000);
      expect(callCount).toBe(4);
      const confirmUrl: string = fetchMock.mock.calls[3]?.[0] ?? '';
      expect(confirmUrl).toContain('getUpdates');
      expect(confirmUrl).toContain('offset=52');
      expect(confirmUrl).toContain('timeout=0');
    });

    it('two sequential waitForReply calls both succeed (scan-all scenario)', async () => {
      const notifier = createNotifier();
      const futureTime = Math.floor(Date.now() / 1000) + 100;
      let callCount = 0;
      fetchMock.mockImplementation(() => {
        callCount++;
        // ── Bank A OTP flow ──
        // 1: getLatestOffset → empty
        if (callCount === 1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, result: [] }) });
        // 2: send prompt A
        if (callCount === 2) return Promise.resolve({ ok: true, text: vi.fn() });
        // 3: poll → Bank A OTP at update_id=51
        if (callCount === 3) return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ ok: true, result: [{ update_id: 51, message: { chat: { id: -100 }, from: MEMBER, text: '111111', date: futureTime } }] }),
        });
        // 4: confirmOffset(52)
        if (callCount === 4) return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, result: [] }) });
        // ── Bank B OTP flow ──
        // 5: getLatestOffset → returns update 51 confirmed, latest is empty
        if (callCount === 5) return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, result: [] }) });
        // 6: send prompt B
        if (callCount === 6) return Promise.resolve({ ok: true, text: vi.fn() });
        // 7: poll → Bank B OTP at update_id=52
        if (callCount === 7) return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ ok: true, result: [{ update_id: 52, message: { chat: { id: -100 }, from: MEMBER, text: '222222', date: futureTime } }] }),
        });
        // 8: confirmOffset(53)
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, result: [] }) });
      });

      const resultA = await notifier.waitForReply('OTP for Bank A:', 5000);
      const resultB = await notifier.waitForReply('OTP for Bank B:', 5000);
      expect(resultA).toBe('111111');
      expect(resultB).toBe('222222');
    });

    it('does not return stale OTP from a previous bank', async () => {
      const notifier = createNotifier();
      const pastTime = Math.floor(Date.now() / 1000) - 10;
      const futureTime = Math.floor(Date.now() / 1000) + 100;
      let callCount = 0;
      fetchMock.mockImplementation(() => {
        callCount++;
        // 1: getLatestOffset → last update is 51 (Bank A's stale OTP)
        if (callCount === 1) return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ ok: true, result: [{ update_id: 51 }] }),
        });
        // 2: send prompt
        if (callCount === 2) return Promise.resolve({ ok: true, text: vi.fn() });
        // 3: poll(offset=52) → Bank A's stale OTP NOT returned (it's before sentAt)
        if (callCount === 3) return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ ok: true, result: [{ update_id: 52, message: { chat: { id: -100 }, from: MEMBER, text: '111111', date: pastTime } }] }),
        });
        // 4: poll(offset=53) → Bank B's real OTP
        if (callCount === 4) return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ ok: true, result: [{ update_id: 53, message: { chat: { id: -100 }, from: MEMBER, text: '222222', date: futureTime } }] }),
        });
        // 5: confirmOffset(54)
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, result: [] }) });
      });
      const result = await notifier.waitForReply('OTP for Bank B:', 5000);
      expect(result).toBe('222222');
    });

    it('confirmation failure does not break waitForReply', async () => {
      const notifier = createNotifier();
      const futureTime = Math.floor(Date.now() / 1000) + 100;
      let callCount = 0;
      fetchMock.mockImplementation(() => {
        callCount++;
        if (callCount === 1) return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, result: [] }) });
        if (callCount === 2) return Promise.resolve({ ok: true, text: vi.fn() });
        if (callCount === 3) return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ ok: true, result: [{ update_id: 1, message: { chat: { id: -100 }, from: MEMBER, text: '654321', date: futureTime } }] }),
        });
        // 4: confirmOffset fails
        return Promise.reject(new Error('Network error'));
      });
      const result = await notifier.waitForReply('Enter OTP:', 5000);
      expect(result).toBe('654321');
    });
  });

  describe('registerCommands', () => {
    it('registers base commands via setMyCommands API', async () => {
      const notifier = createNotifier();
      await notifier.registerCommands();
      expect(fetchMock).toHaveBeenCalledWith(
        'https://api.telegram.org/bot123:ABC/setMyCommands',
        expect.objectContaining({ method: 'POST' })
      );
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.commands).toHaveLength(4);
      expect(body.commands.map((c: { command: string }) => c.command)).toEqual(['scan', 'status', 'logs', 'help']);
    });

    it('includes extra commands when provided', async () => {
      const notifier = createNotifier();
      await notifier.registerCommands([{ command: 'watch', description: 'Check spending' }]);
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.commands).toHaveLength(5);
      expect(body.commands[2].command).toBe('watch');
    });

    it('filters out invalid commands (uppercase, too long)', async () => {
      const notifier = createNotifier();
      await notifier.registerCommands([
        { command: 'INVALID', description: 'uppercase' },
        { command: 'a'.repeat(33), description: 'too long command' },
        { command: 'valid_cmd', description: 'ok' }
      ]);
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      const names = body.commands.map((c: { command: string }) => c.command);
      expect(names).toContain('valid_cmd');
      expect(names).not.toContain('INVALID');
    });

    it('returns failure on API error', async () => {
      fetchMock.mockResolvedValue({ ok: false, status: 400, text: vi.fn().mockResolvedValue('Bad Request') });
      const notifier = createNotifier();
      const result = await notifier.registerCommands();
      expect(result.success).toBe(false);
      if (result.success) throw new Error('expected failure');
      expect(result.message).toContain('Failed to register commands');
    });
  });

  describe('downloadPhoto', () => {
    it('downloads photo successfully', async () => {
      const notifier = createNotifier();
      fetchMock
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ ok: true, result: { file_path: 'photos/file.jpg' } }) })
        .mockResolvedValueOnce({ ok: true, arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)) });
      const result = await notifier.downloadPhoto('file-id-123');
      expect(result.success).toBe(true);
      assertProcedureSuccess(result);
      expect(Buffer.isBuffer(result.data)).toBe(true);
    });

    it('returns failure when getFile fails', async () => {
      const notifier = createNotifier();
      fetchMock.mockResolvedValueOnce({ ok: false, status: 404 });
      const result = await notifier.downloadPhoto('bad-id');
      expect(result.success).toBe(false);
    });

    it('returns failure when getFile returns no file_path', async () => {
      const notifier = createNotifier();
      fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ ok: false }) });
      const result = await notifier.downloadPhoto('bad-id');
      expect(result.success).toBe(false);
    });

    it('returns failure when photo download HTTP fails', async () => {
      const notifier = createNotifier();
      fetchMock
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ ok: true, result: { file_path: 'photos/file.jpg' } }) })
        .mockResolvedValueOnce({ ok: false, status: 500 });
      const result = await notifier.downloadPhoto('file-id');
      expect(result.success).toBe(false);
    });

    it('returns failure on network error', async () => {
      const notifier = createNotifier();
      fetchMock.mockRejectedValueOnce(new Error('network down'));
      const result = await notifier.downloadPhoto('file-id');
      expect(result.success).toBe(false);
      if (result.success) throw new Error('expected failure');
      expect(result.message).toContain('network down');
    });
  });

  describe('sendInlineMenu', () => {
    it('sends inline keyboard successfully', async () => {
      const notifier = createNotifier();
      fetchMock.mockResolvedValueOnce({ ok: true });
      const keyboard = [[{ text: 'Option A', callback_data: 'a' }]];
      const result = await notifier.sendInlineMenu('Pick one:', keyboard);
      expect(result.success).toBe(true);
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.reply_markup.inline_keyboard).toEqual(keyboard);
    });

    it('returns failure on HTTP error', async () => {
      const notifier = createNotifier();
      fetchMock.mockResolvedValueOnce({ ok: false, status: 403 });
      const result = await notifier.sendInlineMenu('text', [[{ text: 'A', callback_data: 'a' }]]);
      expect(result.success).toBe(false);
    });

    it('returns failure on network error', async () => {
      const notifier = createNotifier();
      fetchMock.mockRejectedValueOnce(new Error('timeout'));
      const result = await notifier.sendInlineMenu('text', [[{ text: 'A', callback_data: 'a' }]]);
      expect(result.success).toBe(false);
      if (result.success) throw new Error('expected failure');
      expect(result.message).toContain('timeout');
    });
  });

  describe('sendScanMenu', () => {
    it('posts inline keyboard with scan_all + per-bank buttons and returns menu-sent', async () => {
      const notifier = createNotifier();
      fetchMock.mockResolvedValueOnce({ ok: true, text: vi.fn() });
      const result = await notifier.sendScanMenu(['discount', 'visaCal', 'amex']);
      expect(result.success).toBe(true);
      if (result.success) expect(result.data.status).toBe('menu-sent');
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.reply_markup.inline_keyboard[0]).toEqual([
        { text: '🏦 All banks', callback_data: 'scan_all' },
      ]);
      expect(body.reply_markup.inline_keyboard).toContainEqual([
        { text: 'discount', callback_data: 'scan:discount' },
        { text: 'visaCal', callback_data: 'scan:visaCal' },
      ]);
      const callbackData = body.reply_markup.inline_keyboard
        .flat()
        .map((button: { callback_data: string }) => button.callback_data);
      expect(callbackData).toEqual(expect.arrayContaining([
        'scan_all',
        'scan:discount',
        'scan:visaCal',
        'scan:amex',
      ]));
    });

    it('returns fail (Procedure contract) when Telegram API responds non-OK', async () => {
      const notifier = createNotifier();
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 429,
        text: vi.fn().mockResolvedValue('{"ok":false,"description":"Too Many Requests"}'),
      });
      const result = await notifier.sendScanMenu(['discount']);
      expect(result.success).toBe(false);
      if (!result.success) expect(result.message).toMatch(/429/);
    });

    it('returns fail (Procedure contract) when underlying fetch rejects', async () => {
      const notifier = createNotifier();
      fetchMock.mockRejectedValueOnce(new Error('ECONNRESET'));
      const result = await notifier.sendScanMenu(['discount']);
      expect(result.success).toBe(false);
      if (!result.success) expect(result.message).toMatch(/ECONNRESET/);
    });
  });
});
