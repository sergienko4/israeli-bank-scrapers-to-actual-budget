import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  checkActualBudget, checkActualServer, checkTelegramToken, checkWebhookUrl,
} from '../../src/Config/Validators/ConfigOnlineChecker.js';
import { fakeImporterConfig, fakeTelegramConfig } from '../helpers/factories.js';

/** One request a check sent: its method, its URL and the time limit of its abort signal. */
interface ISentRequest {
  method: string;
  url: string;
  limitMs: number | undefined;
}

const config = fakeImporterConfig();
const { serverURL } = config.actual.init;
const telegram = fakeTelegramConfig();
const WEBHOOK_URL = 'https://hooks.example.test/notify';

/**
 * Builds a successful response stand-in with a JSON body.
 * @param body - The parsed JSON body.
 * @returns A minimal 200 response.
 */
function okReply(body: unknown): object {
  return { ok: true, status: 200, json: async (): Promise<unknown> => body };
}

/**
 * Stubs fetch to return the given replies in order, recording each request with
 * the time limit its abort signal was created with.
 * @param replies - Responses to return, one per request.
 * @returns The requests sent, filled as the check runs.
 */
function recordRequests(replies: readonly object[]): ISentRequest[] {
  const limits = new WeakMap<AbortSignal, number>();
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((limitMs: number) => {
    const signal = new AbortController().signal;
    limits.set(signal, limitMs);
    return signal;
  });
  const sent: ISentRequest[] = [];
  const queue = [...replies];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const limitMs = init?.signal ? limits.get(init.signal) : undefined;
    // Each signal counts once, so one signal shared by two requests shows as no limit.
    if (init?.signal) limits.delete(init.signal);
    sent.push({ method: init?.method ?? 'GET', url, limitMs });
    return queue.shift();
  }));
  return sent;
}

// The import sets no request timeout on the Actual server, and the server's login
// runs a slow password hash, so those requests get 15 s; Telegram and webhooks keep 5 s.
const CASES = [
  {
    name: 'Actual server reachability', limit: '15 s',
    run: () => checkActualServer(config),
    replies: [okReply({})],
    expected: [{ method: 'GET', url: serverURL, limitMs: 15_000 }],
  },
  {
    name: 'Actual budget', limit: '15 s',
    run: () => checkActualBudget(config),
    replies: [
      okReply({ data: { token: 'session-token' } }),
      okReply({ data: [{ groupId: config.actual.budget.syncId }] }),
    ],
    expected: [
      { method: 'POST', url: `${serverURL}/account/login`, limitMs: 15_000 },
      { method: 'GET', url: `${serverURL}/sync/list-user-files`, limitMs: 15_000 },
    ],
  },
  {
    name: 'Telegram token', limit: '5 s',
    run: () => checkTelegramToken(telegram),
    replies: [okReply({ ok: true, result: { username: 'importer_bot' } })],
    expected: [{ method: 'GET', url: `https://api.telegram.org/bot${telegram.botToken}/getMe`, limitMs: 5_000 }],
  },
  {
    name: 'webhook', limit: '5 s',
    run: () => checkWebhookUrl(WEBHOOK_URL),
    replies: [okReply({})],
    expected: [{ method: 'HEAD', url: WEBHOOK_URL, limitMs: 5_000 }],
  },
];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('online check time limits', () => {
  it.each(CASES)('allows $limit per request for the $name check', async ({ run, replies, expected }) => {
    const sent = recordRequests(replies);

    const result = await run();

    expect(result.status).toBe('pass');
    expect(sent).toEqual(expected);
  });
});
