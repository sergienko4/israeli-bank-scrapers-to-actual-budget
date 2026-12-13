/**
 * LiveScrapeStrategy tests — covers retry strategy selection, OTP retry,
 * session clearing, and OTP-retriever setup previously embedded in
 * BankScraper.
 */

import { faker } from '@faker-js/faker';
import type { CompanyTypes } from '@sergienko4/israeli-bank-scrapers';
import { createScraper } from '@sergienko4/israeli-bank-scrapers';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import buildCredentials from '../../../src/Scraper/CredentialsBuilder.js';
import { LiveScrapeStrategy } from '../../../src/Scraper/Strategies/LiveScrapeStrategy.js';
import type { IBankScrapeStrategyOpts } from '../../../src/Scraper/Strategies/IBankScrapeStrategy.js';
import type { IBankTokenStore } from '../../../src/Scraper/Tokens/BankTokenStore.js';
import type { IRefusedTokens } from '../../../src/Scraper/Tokens/RefusedTokens.js';
import loginFingerprint from '../../../src/Scraper/Tokens/LoginFingerprint.js';
import type { IRetryStrategy } from '../../../src/Resilience/RetryStrategy.js';
import { ExponentialBackoffRetry } from '../../../src/Resilience/RetryStrategy.js';
import type { ITimeoutWrapper } from '../../../src/Resilience/TimeoutWrapper.js';
import type { ITwoFactorPrompter } from '../../../src/Services/ITwoFactorPrompter.js';
import type { IRawScrape, Procedure } from '../../../src/Types/Index.js';
import type { IApiDirectBank } from '../../helpers/apiDirectBanks.js';
import { API_DIRECT_BANKS, apiDirectEntry } from '../../helpers/apiDirectBanks.js';
import { fakeBankConfig, fakeImporterConfig } from '../../helpers/factories.js';
import { TEST_CREDENTIAL_SHORT } from '../../helpers/testCredentials.js';
import { fakeToken, makeRefusals, makeStore } from '../BankTokenStoreFixture.js';

const mockScraper = { scrape: vi.fn() };
vi.mock('@sergienko4/israeli-bank-scrapers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sergienko4/israeli-bank-scrapers')>();
  return { ...actual, createScraper: vi.fn(() => mockScraper) };
});

vi.mock('../../../src/Scraper/CredentialsBuilder.js', () => ({
  default: vi.fn(() => ({ username: 'u', password: TEST_CREDENTIAL_SHORT })),
}));

const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

type RetryExecuteMock = IRetryStrategy['execute'] & ReturnType<typeof vi.fn>;
type TimeoutWrapMock = ITimeoutWrapper['wrap'] & ReturnType<typeof vi.fn>;

const retryStrategy = {
  execute: vi.fn(async (fn: () => Promise<unknown>, operationName: string) => {
    void operationName;
    return await fn();
  }) as unknown as RetryExecuteMock,
} satisfies IRetryStrategy;
const noRetryStrategy = {
  execute: vi.fn(async (fn: () => Promise<unknown>, operationName: string) => {
    void operationName;
    return await fn();
  }) as unknown as RetryExecuteMock,
} satisfies IRetryStrategy;
const timeoutWrapper = {
  wrap: vi.fn(async (p: Promise<unknown>, timeoutMs: number, operationName: string) => {
    void timeoutMs;
    void operationName;
    return await p;
  }) as unknown as TimeoutWrapMock,
} satisfies ITimeoutWrapper;
const notificationService = {
  sendMessage: vi.fn(), sendSummary: vi.fn(), sendError: vi.fn(),
};

/**
 * Constructs a default LiveScrapeStrategy with shared mock collaborators.
 * @param bankTokens - Token store the strategy reads and writes; an empty one unless given.
 * @param refusedTokens - Refused-token registry; an empty one unless given.
 * @returns LiveScrapeStrategy ready for invocation.
 */
function makeStrategy(
  bankTokens: IBankTokenStore = makeStore().store, refusedTokens: IRefusedTokens = makeRefusals(),
): LiveScrapeStrategy {
  return new LiveScrapeStrategy({
    config: fakeImporterConfig(),
    retryStrategy, noRetryStrategy, timeoutWrapper,
    twoFactorPrompter: null,
    notificationService: notificationService as never,
    bankTokens, refusedTokens,
  });
}

/**
 * Constructs a LiveScrapeStrategy over the retry policies the importer ships.
 *
 * The shared mocks rethrow a try's own error, so they cannot show what the
 * shipped policy throws once its budget is spent; these are the real thing.
 * @param bankTokens - Token store the strategy reads and writes; an empty one unless given.
 * @param shouldShutdown - Reports a shutdown signal; never one unless given.
 * @returns LiveScrapeStrategy over the shipped retry policies.
 */
function shippedStrategy(
  bankTokens: IBankTokenStore = makeStore().store, shouldShutdown = (): boolean => false,
): LiveScrapeStrategy {
  return new LiveScrapeStrategy({
    config: fakeImporterConfig(),
    retryStrategy: new ExponentialBackoffRetry({ maxAttempts: 3, initialBackoffMs: 0, shouldShutdown }),
    noRetryStrategy: new ExponentialBackoffRetry({ maxAttempts: 1, initialBackoffMs: 0, shouldShutdown }),
    timeoutWrapper,
    twoFactorPrompter: null,
    notificationService: notificationService as never,
    bankTokens, refusedTokens: makeRefusals(),
  });
}

/**
 * Constructs a LiveScrapeStrategy whose 2FA prompter is the given factory.
 * @param createOtpRetriever - Factory the strategy asks for each OTP retriever.
 * @returns LiveScrapeStrategy with that prompter configured.
 */
function promptingStrategy(
  createOtpRetriever: ITwoFactorPrompter['createOtpRetriever'],
): LiveScrapeStrategy {
  return new LiveScrapeStrategy({
    config: fakeImporterConfig(),
    retryStrategy, noRetryStrategy, timeoutWrapper,
    twoFactorPrompter: { createOtpRetriever },
    notificationService: notificationService as never,
    bankTokens: makeStore().store, refusedTokens: makeRefusals(),
  });
}

/**
 * Builds a minimal IBankScrapeStrategyOpts for LiveScrapeStrategy tests.
 * @param overrides - Optional bank-config overrides for the scrape.
 * @returns Opts object suitable for strategy.scrape().
 */
function makeOpts(overrides: Record<string, unknown> = {}): IBankScrapeStrategyOpts {
  return {
    bankId: 'discount', companyType: 'discount' as never,
    bankConfig: fakeBankConfig({ daysBack: 7, ...overrides }),
    startDate: new Date(), logger,
  };
}

/**
 * Reproduces the INIT failure text the provider emits for a landing status.
 *
 * Copied verbatim from the provider's `landingFailureMessage` so this suite
 * fails loudly if the wording the classifier matches on ever drifts.
 * @param status - HTTP status the bank edge served for the landing document.
 * @returns The provider's INIT failure message for that status.
 */
function landingFailure(status: number): string {
  return (
    `INIT ACTION: bank edge served HTTP ${String(status)} for the landing ` +
    `document (https://www.example-bank.co.il/); no later phase can recover from it`
  );
}

/**
 * Emulates the real retry policy, which re-invokes a callback that throws.
 *
 * The shared `retryStrategy` mock runs its callback exactly once, so it cannot
 * show whether a failure was retried. This replacement spends a real attempt
 * budget, making the retry decision observable through the provider call count.
 * @param maxAttempts - Attempt budget mirroring the configured retry count.
 * @returns An execute implementation that retries while the callback throws.
 */
function retryingExecute(maxAttempts: number) {
  return async (fn: () => Promise<unknown>, operationName: string): Promise<unknown> => {
    void operationName;
    let lastError: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        return await fn();
      } catch (error: unknown) {
        lastError = error;
      }
    }
    throw lastError;
  };
}

describe('LiveScrapeStrategy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    retryStrategy.execute.mockImplementation(
      async (fn: () => Promise<unknown>, operationName: string) => {
        void operationName;
        return await fn();
      });
    noRetryStrategy.execute.mockImplementation(
      async (fn: () => Promise<unknown>, operationName: string) => {
        void operationName;
        return await fn();
      });
    timeoutWrapper.wrap.mockImplementation(
      async (p: Promise<unknown>, timeoutMs: number, operationName: string) => {
        void timeoutMs;
        void operationName;
        return await p;
      });
  });

  it('delegates to retryStrategy.execute for a normal scrape', async () => {
    mockScraper.scrape.mockResolvedValue({ success: true, accounts: [] });
    const result = await makeStrategy().scrape(makeOpts());
    expect(retryStrategy.execute).toHaveBeenCalled();
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.raw.success).toBe(true);
  });

  it('uses noRetryStrategy for twoFactorAuth banks', async () => {
    mockScraper.scrape.mockResolvedValue({ success: true, accounts: [] });
    await makeStrategy().scrape(makeOpts({ twoFactorAuth: true }));
    expect(noRetryStrategy.execute).toHaveBeenCalled();
    expect(retryStrategy.execute).not.toHaveBeenCalled();
  });

  it('retries once on INVALID_OTP and reports attemptCount=2', async () => {
    mockScraper.scrape
      .mockResolvedValueOnce({ success: false, errorType: 'INVALID_OTP', accounts: [] })
      .mockResolvedValueOnce({ success: true, accounts: [] });
    const result = await makeStrategy().scrape(makeOpts());
    expect(notificationService.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('rejected'));
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.attemptCount).toBe(2);
  });

  it('tells the user a new code is on its way after INVALID_OTP, for a bank that is not API-direct', async () => {
    mockScraper.scrape
      .mockResolvedValueOnce({ success: false, errorType: 'INVALID_OTP', accounts: [] })
      .mockResolvedValueOnce({ success: true, accounts: [] });
    await makeStrategy().scrape(makeOpts());
    expect(notificationService.sendMessage.mock.calls).toEqual([[
      '⚠️ OTP for <b>discount</b> was rejected. A new code will be requested — please check your SMS.',
    ]]);
  });

  it('escapes the bank id in the notice that a new code is on its way', async () => {
    mockScraper.scrape
      .mockResolvedValueOnce({ success: false, errorType: 'INVALID_OTP', accounts: [] })
      .mockResolvedValueOnce({ success: true, accounts: [] });
    await makeStrategy().scrape({ ...makeOpts(), bankId: 'disc<i>ount&' });
    expect(notificationService.sendMessage.mock.calls).toEqual([[
      '⚠️ OTP for <b>disc&lt;i&gt;ount&amp;</b> was rejected. A new code will be requested — please check your SMS.',
    ]]);
  });

  /**
   * For an API-direct bank a retry would be a new login, which sends another
   * SMS, so a rejected code ends that bank's run without asking for another.
   */
  describe.each(API_DIRECT_BANKS)('INVALID_OTP from $name', (bank: IApiDirectBank) => {
    /**
     * Scrapes the bank once with a code the bank rejects on every login.
     * @param bankId - Bank id the run reports under.
     * @returns The strategy's result.
     */
    async function scrapeWithRejectedCode(bankId = bank.bankId): Promise<Procedure<IRawScrape>> {
      mockScraper.scrape.mockResolvedValue({ success: false, errorType: 'INVALID_OTP', accounts: [] });
      return await makeStrategy().scrape({
        bankId, companyType: bank.companyType as CompanyTypes, accountKey: 'primary',
        bankConfig: apiDirectEntry(bank, { twoFactorAuth: true }), startDate: new Date(), logger,
        otpRetriever: () => Promise.resolve(faker.string.numeric(6)),
      });
    }

    it('returns the rejection after one login, without asking for a second code', async () => {
      const result = await scrapeWithRejectedCode();
      expect(createScraper).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ success: true, data: { attemptCount: 1, raw: { errorType: 'INVALID_OTP' } } });
    });

    it('warns once that this run asks for no new code', async () => {
      await scrapeWithRejectedCode();
      const otpWarnings = logger.warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('OTP'));
      expect(otpWarnings).toEqual([`  ⚠️  OTP rejected for ${bank.bankId} — this run asks for no new code`]);
    });

    it('notifies once that this run asks for no new code', async () => {
      await scrapeWithRejectedCode();
      expect(notificationService.sendMessage.mock.calls).toEqual([[
        `⚠️ OTP for <b>${bank.bankId}</b> was rejected. This run asks for no new code; `
        + 'the next run can ask for a new one.',
      ]]);
    });

    it('escapes the bank id in that notice', async () => {
      await scrapeWithRejectedCode(`${bank.bankId}<i>&`);
      expect(notificationService.sendMessage.mock.calls).toEqual([[
        `⚠️ OTP for <b>${bank.bankId}&lt;i&gt;&amp;</b> was rejected. This run asks for no new code; `
        + 'the next run can ask for a new one.',
      ]]);
    });
  });

  /**
   * A run whose result proves Pepper's stored device state dead removes it, so
   * the next run enrolls again with one SMS code; any other failure keeps it.
   */
  describe('a stored Pepper device state', () => {
    const pepper = API_DIRECT_BANKS.find((bank) => bank.bankId === 'pepper');

    /**
     * Scrapes Pepper once over a store holding the entry's device state.
     * @param result - What the provider returns.
     * @param build - Builds the strategy over the store; the shared mocks unless given.
     * @returns The keys the store holds afterwards.
     */
    async function scrapeWithState(
      result: Record<string, unknown>,
      build: (store: IBankTokenStore) => LiveScrapeStrategy = makeStrategy,
    ): Promise<string[]> {
      if (pepper === undefined) throw new Error('Pepper is not an API-direct bank');
      const { store } = makeStore();
      const bankConfig = apiDirectEntry(pepper);
      const login = loginFingerprint(pepper.companyType, bankConfig);
      if (!login.success) throw new Error(login.message);
      store.write('pepper-device:primary', fakeToken(), login.data);
      store.write('pepper:primary', fakeToken(), login.data);
      mockScraper.scrape.mockResolvedValue(result);
      await build(store).scrape({
        bankId: 'pepper', companyType: pepper.companyType as CompanyTypes, accountKey: 'primary',
        bankConfig, startDate: new Date(), logger, otpRetriever: () => Promise.resolve(faker.string.numeric(6)),
      });
      const holds = (key: string): boolean => {
        const view = store.read(key);
        return view.success && view.data.record.token !== '';
      };
      return ['pepper-device:primary', 'pepper:primary'].filter(holds);
    }

    it('removes the state when Pepper refuses it at login', async () => {
      const kept = await scrapeWithState({
        success: false, errorType: 'GENERIC',
        errorMessage: 'login HTTP 401',
      });
      expect(kept).toEqual(['pepper:primary']);
      expect(logger.warn).toHaveBeenCalledWith(
        '  ⚠️  Removed the Pepper device state for pepper-device:primary; the next run asks for one SMS code',
      );
    });

    it('keeps the state when the login only timed out', async () => {
      const kept = await scrapeWithState({
        success: false, errorType: 'TIMEOUT',
        errorMessage: 'login TIMEOUT',
      });
      expect(kept).toEqual(['pepper-device:primary', 'pepper:primary']);
    });

    it('removes the state when the shipped single-try policy spends its budget', async () => {
      const kept = await scrapeWithState({
        success: false, errorType: 'GENERIC',
        errorMessage: 'login HTTP 401',
      }, (store) => shippedStrategy(store));
      expect(kept).toEqual(['pepper:primary']);
    });
  });

  /**
   * A stored long-term token whose session the bank revoked fails every run
   * that sends it at the first data call, so the run that proves it retires
   * it and the next run logs in with an SMS code.
   */
  describe('a long-term token whose session the bank revoked', () => {
    const payBox = API_DIRECT_BANKS.find((bank) => bank.bankId === 'paybox');
    const sessionRefused = {
      success: false, errorType: 'GENERIC',
      errorMessage: 'getKey missing key material (code=404 keys=[code,message])',
    };

    it('is retired, so the next run logs in without it', async () => {
      if (payBox === undefined) throw new Error('PayBox is not an API-direct bank');
      const { store, fileSystem } = makeStore();
      const strategy = makeStrategy(store, makeRefusals(fileSystem));
      const bankConfig = apiDirectEntry(payBox);
      const login = loginFingerprint(payBox.companyType, bankConfig);
      if (!login.success) throw new Error(login.message);
      const token = fakeToken();
      store.write('paybox:primary', token, login.data);
      mockScraper.scrape.mockResolvedValueOnce(sessionRefused).mockResolvedValueOnce({ success: true, accounts: [] });
      const opts = {
        bankId: 'paybox', companyType: payBox.companyType as CompanyTypes, accountKey: 'primary',
        bankConfig, startDate: new Date(), logger, otpRetriever: () => Promise.resolve(faker.string.numeric(6)),
      };

      await strategy.scrape(opts);
      await strategy.scrape(opts);

      const sent = vi.mocked(buildCredentials).mock.calls.map(([config]) => config.otpLongTermToken);
      expect(sent).toEqual([token, undefined]);
      expect(logger.warn).toHaveBeenCalledWith('  ⚠️  The stored long-term token for paybox:primary '
        + 'was not accepted; it is retired, so the next run logs in without it');
    });
  });

  describe('the shipped retry policy', () => {
    const transient = {
      success: false, errorType: 'GENERIC', errorMessage: 'socket hang up', accounts: [],
    };

    it('returns the provider\'s own result once the retrying policy spends its budget', async () => {
      mockScraper.scrape.mockResolvedValue(transient);
      const result = await shippedStrategy().scrape(makeOpts());
      expect(mockScraper.scrape).toHaveBeenCalledTimes(3);
      expect(result.success && result.data.raw).toMatchObject(transient);
    });

    it('returns the provider\'s own result after the single try a 2FA bank gets', async () => {
      mockScraper.scrape.mockResolvedValue(transient);
      const result = await shippedStrategy().scrape(makeOpts({ twoFactorAuth: true }));
      expect(mockScraper.scrape).toHaveBeenCalledTimes(1);
      expect(result.success && result.data.raw).toMatchObject(transient);
    });

    it('still fails a scrape whose every try timed out', async () => {
      mockScraper.scrape.mockReturnValue(new Promise(() => undefined));
      timeoutWrapper.wrap.mockRejectedValue(new Error('Scraping discount timed out'));
      const scraping = shippedStrategy().scrape(makeOpts());
      await expect(scraping).rejects.toThrow('Last error: Scraping discount timed out');
    });

    it('still cancels a scrape when shutdown begins between tries', async () => {
      mockScraper.scrape.mockResolvedValue(transient);
      let checks = 0;
      const isShuttingDown = (): boolean => (checks += 1) > 1;
      const scraping = shippedStrategy(makeStore().store, isShuttingDown).scrape(makeOpts());
      await expect(scraping).rejects.toThrow('cancelled due to shutdown');
      expect(mockScraper.scrape).toHaveBeenCalledTimes(1);
    });

    it('passes on a thrown value that is not an Error', async () => {
      retryStrategy.execute.mockRejectedValue('policy gave up');
      await expect(makeStrategy().scrape(makeOpts())).rejects.toBe('policy gave up');
    });
  });

  it('reports attemptCount=1 when the first attempt succeeds', async () => {
    mockScraper.scrape.mockResolvedValue({ success: true, accounts: [] });
    const result = await makeStrategy().scrape(makeOpts());
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.attemptCount).toBe(1);
  });

  it('fails with status="unknown-bank" when companyType is undefined', async () => {
    const opts: IBankScrapeStrategyOpts = {
      bankId: 'mysteryBank',
      bankConfig: fakeBankConfig({ daysBack: 7 }),
      startDate: new Date(), logger,
    };
    const result = await makeStrategy().scrape(opts);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.message).toContain('Unknown bank: mysteryBank');
    expect(result.status).toBe('unknown-bank');
    expect(retryStrategy.execute).not.toHaveBeenCalled();
    expect(noRetryStrategy.execute).not.toHaveBeenCalled();
  });

  it('attaches OTP retriever even when otpLongTermToken is set (cold-fallback)', async () => {
    mockScraper.scrape.mockResolvedValue({ success: true, accounts: [] });
    const createOtpRetriever = vi.fn(() => async () => '123456');
    await promptingStrategy(createOtpRetriever).scrape(makeOpts({
      twoFactorAuth: true, otpLongTermToken: 'placeholder-not-a-jwt',
    }));
    expect(createOtpRetriever).toHaveBeenCalledWith('discount', undefined);
  });

  it('treats a null twoFactorTimeout in config as unset', async () => {
    mockScraper.scrape.mockResolvedValue({ success: true, accounts: [] });
    const createOtpRetriever = vi.fn(() => async () => '123456');
    await promptingStrategy(createOtpRetriever).scrape(makeOpts({
      twoFactorAuth: true, twoFactorTimeout: null,
    }));
    expect(createOtpRetriever).toHaveBeenCalledWith('discount', undefined);
  });

  it('passes a configured twoFactorTimeout to the prompter', async () => {
    mockScraper.scrape.mockResolvedValue({ success: true, accounts: [] });
    const createOtpRetriever = vi.fn(() => async () => '123456');
    await promptingStrategy(createOtpRetriever).scrape(makeOpts({
      twoFactorAuth: true, twoFactorTimeout: 120,
    }));
    expect(createOtpRetriever).toHaveBeenCalledWith('discount', 120);
  });

  describe('terminal landing failures', () => {
    beforeEach(() => {
      retryStrategy.execute.mockImplementation(retryingExecute(3) as never);
    });

    it.each([404, 410])(
      'spends one attempt when the bank edge reports the landing gone (HTTP %i)',
      async (status) => {
        mockScraper.scrape.mockResolvedValue({
          success: false, errorType: 'GENERIC', errorMessage: landingFailure(status),
          accounts: [],
        });
        const result = await makeStrategy().scrape(makeOpts());
        expect(mockScraper.scrape).toHaveBeenCalledTimes(1);
        expect(result.success).toBe(true);
        if (result.success) expect(result.data.raw.success).toBe(false);
      },
    );

    it('still spends the full budget on a transient GENERIC failure', async () => {
      mockScraper.scrape.mockResolvedValue({
        success: false, errorType: 'GENERIC', errorMessage: 'socket hang up', accounts: [],
      });
      const result = await makeStrategy().scrape(makeOpts());
      expect(mockScraper.scrape).toHaveBeenCalledTimes(3);
      expect(result.success).toBe(true);
      if (result.success) expect(result.data.raw.success).toBe(false);
    });

    it.each([403, 429, 503])(
      'still spends the full budget on a challenge-capable landing status (HTTP %i)',
      async (status) => {
        mockScraper.scrape.mockResolvedValue({
          success: false, errorType: 'GENERIC', errorMessage: landingFailure(status),
          accounts: [],
        });
        await makeStrategy().scrape(makeOpts());
        expect(mockScraper.scrape).toHaveBeenCalledTimes(3);
      },
    );
  });
});
