import { afterEach, describe, expect, it, vi } from 'vitest';

import type { IImportSummary } from '../../src/Services/MetricsService.js';
import type DeviceTokenStore from '../../src/Services/Notifications/DeviceTokenStore.js';
import ExpoPushNotifier from '../../src/Services/Notifications/ExpoPushNotifier.js';
import type { INotifier } from '../../src/Services/Notifications/INotifier.js';
import { fakeBankMetrics, fakeImportSummary } from '../helpers/factories.js';

const realFetch = globalThis.fetch;
const TOKEN = 'ExponentPushToken[a]';
const CALLER_TEXT = '⚠️ OTP for <b>leumi</b> was rejected: account 12-345-678901, ₪1,234.56';

/**
 * Builds a DeviceTokenStore stub returning the given tokens.
 * @param tokens - Tokens the stub's list() returns.
 * @returns A store-shaped stub.
 */
function makeStore(tokens: string[]): DeviceTokenStore {
  return { list: () => tokens } as unknown as DeviceTokenStore;
}

/**
 * Builds a minimal import summary for tests.
 * @param failed - Number of failed banks.
 * @returns An IImportSummary.
 */
function summary(failed = 0): IImportSummary {
  return {
    totalBanks: 2,
    successfulBanks: 2 - failed,
    failedBanks: failed,
    totalTransactions: 5,
    totalDuplicates: 0,
    totalDuration: 1000,
    averageDuration: 500,
    successRate: 100,
    banks: [],
  };
}

/**
 * Builds an import summary holding values a push must not carry.
 * @param failedBanks - Number of failed banks.
 * @returns An IImportSummary naming a bank, its error and a count.
 */
function revealingSummary(failedBanks: number): IImportSummary {
  const bank = fakeBankMetrics({ bankName: 'leumi', error: CALLER_TEXT });
  return fakeImportSummary({ banks: [bank], failedBanks, totalTransactions: 7 });
}

/**
 * Replaces fetch with a recorder of every message posted to Expo.
 * @returns The posted messages, filled in as they are sent.
 */
function recordExpo(): unknown[] {
  const posted: unknown[] = [];
  globalThis.fetch = vi.fn((_url: string, init?: RequestInit) => {
    posted.push(...(JSON.parse(String(init?.body)) as unknown[]));
    return Promise.resolve({ ok: true, status: 200 } as Response);
  }) as unknown as typeof fetch;
  return posted;
}

/**
 * The notifier as the import pipeline holds it, which hands it caller text.
 * @returns An ExpoPushNotifier with one registered device.
 */
function pipelineNotifier(): INotifier {
  return new ExpoPushNotifier(makeStore([TOKEN]));
}

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

describe('ExpoPushNotifier', () => {
  it('posts a summary to Expo for each registered token', async () => {
    const calls: { url: string; body: string }[] = [];
    globalThis.fetch = vi.fn((url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body) });
      return Promise.resolve({ ok: true, status: 200 } as Response);
    }) as unknown as typeof fetch;

    await new ExpoPushNotifier(makeStore(['ExponentPushToken[a]'])).sendSummary(summary());
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://exp.host/--/api/v2/push/send');
    expect(calls[0].body).toContain('ExponentPushToken[a]');
    expect(calls[0].body).toContain('Bank import complete');
  });

  it('does not call Expo when there are no tokens', async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await new ExpoPushNotifier(makeStore([])).sendSummary(summary(1));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not throw when Expo returns an error status', async () => {
    globalThis.fetch = vi.fn(() => Promise.resolve({ ok: false, status: 500 } as Response)) as unknown as typeof fetch;
    await expect(new ExpoPushNotifier(makeStore(['t'])).sendSummary(summary(1))).resolves.toBeUndefined();
  });

  it('does not throw when fetch rejects', async () => {
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('network'))) as unknown as typeof fetch;
    await expect(new ExpoPushNotifier(makeStore(['t'])).sendError()).resolves.toBeUndefined();
  });

  it('sends a plain message', async () => {
    const fetchMock = vi.fn(() => Promise.resolve({ ok: true, status: 200 } as Response));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await new ExpoPushNotifier(makeStore(['t'])).sendMessage();
    expect(fetchMock).toHaveBeenCalled();
  });
});

describe('ExpoPushNotifier push text', () => {
  it.each([
    {
      event: 'an import with no failed bank',
      send: () => pipelineNotifier().sendSummary(revealingSummary(0)),
      title: 'Bank import complete',
      body: 'Open the app for details.',
    },
    {
      event: 'an import with a failed bank',
      send: () => pipelineNotifier().sendSummary(revealingSummary(1)),
      title: 'Bank import finished with issues',
      body: 'Open the app for details.',
    },
    {
      event: 'an error',
      send: () => pipelineNotifier().sendError(CALLER_TEXT),
      title: 'Bank import error',
      body: 'Check the importer for details.',
    },
    {
      event: 'a message',
      send: () => pipelineNotifier().sendMessage(CALLER_TEXT),
      title: 'Israeli Bank Importer',
      body: 'You have a new notification.',
    },
  ])('sends only fixed words for $event', async ({ send, title, body }) => {
    const posted = recordExpo();

    await send();

    expect(posted).toEqual([{ to: TOKEN, title, body, sound: 'default' }]);
  });

  it('prompts for an OTP with only the request id as data', async () => {
    const posted = recordExpo();

    await new ExpoPushNotifier(makeStore([TOKEN])).sendOtpRequest('req-1');

    expect(posted).toEqual([{
      to: TOKEN,
      title: 'OTP required',
      body: 'A bank needs a one-time code. Open the app to enter it.',
      sound: 'default',
      data: { type: 'otp', requestId: 'req-1' },
    }]);
  });
});
