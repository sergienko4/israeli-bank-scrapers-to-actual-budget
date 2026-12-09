import { afterEach, describe, it, expect, vi } from 'vitest';
import { buildBatchResult, createTracker } from '../../src/Services/Import/BatchFactory.js';
import {
  buildErrorAnnotations,
  formatBankError,
  formatAuditEntry,
  formatFailedBankLine,
  formatPartialSuccess,
  isFreshEntry,
  truncateForTelegram,
} from '../../src/Services/TelegramCommandFormatters.js';
import type { IAuditEntry, IAuditLog } from '../../src/Services/AuditLogService.js';
import { succeed } from '../../src/Types/ProcedureHelpers.js';
import type { IBankResultsState } from '../../src/Types/Pipeline/Index.js';
import {
  fakeBankQuarantineEntry, fakeBankResult, fakeBankResultsState, fakeIAuditEntry,
} from '../helpers/factories.js';

/** Notice that replaces the older /logs entries cut to fit Telegram's limit. */
const OMITTED = '...(earlier entries omitted)\n';

describe('TelegramCommandFormatters', () => {
  describe('buildErrorAnnotations', () => {
    it('shows critical warning when streak >= 5', () => {
      const lines = buildErrorAnnotations('Check password', 5);
      expect(lines).toContain('  \u{1F6A8} Failed 5+ times in a row \u2014 check credentials');
    });

    it('shows critical warning when streak > 5', () => {
      const lines = buildErrorAnnotations('', 7);
      expect(lines).toContain('  \u{1F6A8} Failed 5+ times in a row \u2014 check credentials');
      expect(lines).toHaveLength(1);
    });
  });

  describe('formatBankError', () => {
    it('formats bank error with error message', () => {
      const bank = { name: 'discount', status: 'failure', error: 'INVALID_PASSWORD', txns: 0 };
      const result = formatBankError(bank);
      expect(result).toContain('discount');
      expect(result).toContain('INVALID_PASSWORD');
    });

    it('formats bank error without error message', () => {
      const bank = { name: 'discount', status: 'failure', txns: 0 };
      const result = formatBankError(bank);
      expect(result).toContain('discount');
      expect(result).not.toContain(':');
    });

    it('includes streak from audit log when provided', () => {
      const bank = { name: 'discount', status: 'failure', error: 'Error', txns: 0 };
      const auditLog: IAuditLog = {
        record: vi.fn(),
        getRecent: vi.fn(),
        getLastFailedBanks: vi.fn(),
        getConsecutiveFailures: vi.fn().mockReturnValue(succeed(5)),
      };
      const result = formatBankError(bank, auditLog);
      expect(result).toContain('5+ times');
    });

    it('uses streak 0 when auditLog is undefined', () => {
      const bank = { name: 'discount', status: 'failure', error: 'Error', txns: 0 };
      const result = formatBankError(bank);
      expect(result).not.toContain('times in a row');
    });

    it('tells the operator what to do when the one SMS login hid the real failure', () => {
      const error = 'GENERIC — this scrape has already spent its one cold login; '
        + 'the session cannot be re-minted in-run — start a new scrape';
      const bank = { name: 'oneZero', status: 'failure', error, txns: 0 };

      const [, advice] = formatBankError(bank).split('\n');

      expect(advice).toContain('💡 The login failed, and the scraper hid the real reason');
      expect(advice).toContain('remove otpLongTermToken for this bank and keep twoFactorAuth on');
      expect(advice).not.toContain('Run the import again');
    });
  });

  describe('formatAuditEntry', () => {
    it('handles timestamp without T separator', () => {
      const entry: IAuditEntry = {
        timestamp: '2026-03-23',
        totalBanks: 1, successfulBanks: 1, failedBanks: 0,
        totalTransactions: 5, totalDuplicates: 0,
        totalDuration: 5000, successRate: 100,
        banks: [],
      };
      const result = formatAuditEntry(entry);
      expect(result).toContain('2026-03-23');
      expect(result).toContain('5 txns');
    });
  });

  describe('truncateForTelegram', () => {
    it('returns truncated text without newline when trimmed has no newline', () => {
      // Create a single very long line with no newlines so that after slicing
      // there is no newline to split on
      const longLine = 'A'.repeat(5000);
      const result = truncateForTelegram([longLine], 0);
      expect(result).toContain('...(earlier entries omitted)');
    });

    it('returns entries that exactly fill the space left by the wrapper unchanged', () => {
      const entries = ['a'.repeat(2000), 'b'.repeat(2039)];

      expect(truncateForTelegram(entries, 56)).toBe(entries.join('\n'));
    });

    it.each([0, 56, 4000, 4067, 4068, 4076, 4096, 5000])(
      'never returns more than the space a %i-character wrapper leaves', (reserved) => {
        const result = truncateForTelegram(['A'.repeat(5000)], reserved);

        expect(result.length).toBeLessThanOrEqual(Math.max(4096 - reserved, 0));
      });

    it('returns only the omission notice when no entry fits beside it', () => {
      expect(truncateForTelegram(['A'.repeat(5000)], 4096 - OMITTED.length)).toBe(OMITTED);
    });

    it.each([56, 57, 58, 59])(
      'never starts the kept entries inside an HTML entity (%i-character wrapper)', (reserved) => {
        const result = truncateForTelegram(['&lt;'.repeat(1500)], reserved);

        expect(result.slice(0, OMITTED.length)).toBe(OMITTED);
        expect(result.slice(OMITTED.length)).toMatch(/^(?:&lt;)+$/);
      });
  });

  describe('escaping untrusted text', () => {
    const MARKUP = 'a<b>&<a href="https://evil.example">x</a>';
    const ESCAPED = 'a&lt;b&gt;&amp;&lt;a href="https://evil.example"&gt;x&lt;/a&gt;';

    it('escapes the name and error of a failed bank', () => {
      expect(formatFailedBankLine('<i>bank</i>', MARKUP)).toBe(`• &lt;i&gt;bank&lt;/i&gt;: ${ESCAPED}`);
    });

    it('cuts a failed bank error to 80 characters before escaping it', () => {
      const line = formatFailedBankLine('discount', `${'x'.repeat(79)}<b>`);

      expect(line).toBe(`• discount: ${'x'.repeat(79)}&lt;`);
    });

    it('escapes the name and error of a quarantined bank', () => {
      const state = fakeBankResultsState({
        successful: [],
        quarantined: [fakeBankQuarantineEntry({
          bankName: '<i>bank</i>', stage: 'scrape', error: new Error(MARKUP),
        })],
        totalBanks: 1,
      });

      const lines = formatPartialSuccess(state, '1.0').split('\n');

      expect(lines[2]).toBe(`• &lt;i&gt;bank&lt;/i&gt; [scrape]: ${ESCAPED}`);
    });
  });

  describe('formatPartialSuccess', () => {
    /**
     * Builds an IBankResultsState fixture for partial-success tests.
     * Wraps the shared {@link fakeBankResultsState} factory with the
     * indexed-name layout asserted in these tests (1 success + N quarantined).
     * @param quarantinedCount - Number of quarantine entries to synthesize.
     * @returns Frozen bank results state.
     */
    function makeState(quarantinedCount: number): IBankResultsState {
      return fakeBankResultsState({
        successful: [fakeBankResult({
          bankName: 'ok-bank', imported: 5, skipped: 0, durationMs: 200,
        })],
        quarantinedCount,
        stage: 'scrape',
        totalBanks: 1 + quarantinedCount,
      });
    }

    it('renders header with OK/total counts and duration', () => {
      const out = formatPartialSuccess(makeState(2), '12.34');
      expect(out).toContain('Partial success (12.34s)');
      expect(out).toContain('1/3 banks OK');
      expect(out).toContain('Quarantined:');
      expect(out).toContain('bank-0');
      expect(out).toContain('bank-1');
      expect(out).toContain('Use /retry to re-import quarantined banks.');
    });

    it('caps quarantined display at 10 and reports overflow', () => {
      const out = formatPartialSuccess(makeState(13), '1.00');
      expect(out).toContain('bank-0');
      expect(out).toContain('bank-9');
      expect(out).not.toContain('bank-10');
      expect(out).toContain('...and 3 more');
    });

    it('annotates each line with stage and truncated error', () => {
      const state = fakeBankResultsState({
        successful: [],
        quarantined: [fakeBankQuarantineEntry({
          bankName: 'leumi', stage: 'import',
          error: new Error('A'.repeat(200)), durationMs: 50,
        })],
        totalBanks: 1,
      });
      const out = formatPartialSuccess(state, '0.50');
      expect(out).toContain('leumi [import]');
      expect(out).toMatch(/A{80}(?!A)/);
    });

    it('includes streak annotation from audit log when provided', () => {
      const auditLog: IAuditLog = {
        record: vi.fn(),
        getRecent: vi.fn(),
        getLastFailedBanks: vi.fn(),
        getConsecutiveFailures: vi.fn().mockReturnValue(succeed(5)),
      };
      const state = fakeBankResultsState({
        successful: [],
        quarantined: [fakeBankQuarantineEntry({
          bankName: 'leumi', stage: 'scrape',
          error: new Error('boom'), durationMs: 10,
        })],
        totalBanks: 1,
      });
      const out = formatPartialSuccess(state, '0.1', auditLog);
      expect(out).toContain('5+ times');
    });

    it('omits overflow line when quarantine count is at or below the cap', () => {
      const out = formatPartialSuccess(makeState(10), '0.0');
      expect(out).not.toContain('...and');
    });
  });
});

describe('isFreshEntry', () => {
  const batchStart = new Date('2026-09-27T10:00:00.000Z').getTime();

  afterEach(() => { vi.useRealTimers(); });

  /**
   * Runs a real batch that starts at `batchStart` and ends 10 ms later, then
   * asks 20 ms after the end whether one audit entry belongs to it.
   * @param entryOffsetMs - When the entry was written, relative to the batch start.
   * @returns Whether the entry counts as written during the batch.
   */
  function isFreshWhenAskedLate(entryOffsetMs: number): boolean {
    vi.useFakeTimers({ now: batchStart });
    const tracker = createTracker('batch-1', { source: 'telegram' }, 1);
    const entry = fakeIAuditEntry({ timestamp: new Date(batchStart + entryOffsetMs).toISOString() });
    vi.setSystemTime(batchStart + 10);
    const batch = buildBatchResult(tracker);
    vi.setSystemTime(batchStart + 30);
    return isFreshEntry(entry, batch);
  }

  it('keeps an entry written during the batch fresh when the reply is built later', () => {
    expect(isFreshWhenAskedLate(5)).toBe(true);
  });

  it('keeps an entry written at the exact batch start fresh', () => {
    expect(isFreshWhenAskedLate(0)).toBe(true);
  });

  it('treats an entry written before the batch started as stale', () => {
    expect(isFreshWhenAskedLate(-1)).toBe(false);
  });

  it('keeps an entry written at the exact batch end fresh', () => {
    expect(isFreshWhenAskedLate(10)).toBe(true);
  });

  it('treats an entry written after the batch ended as stale', () => {
    expect(isFreshWhenAskedLate(11)).toBe(false);
  });
});
