import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { NetworkError } from '../../../src/Errors/ErrorTypes.js';
import TelegramApiClient from '../../../src/Services/Notifications/TelegramApiClient.js';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../../src/Logger/Index.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../src/Logger/Index.js')>(),
  getLogger: () => mockLogger,
}));

/** Telegram's answer to a message whose HTML it cannot parse. */
const PARSE_ERROR = JSON.stringify({
  ok: false, error_code: 400,
  description: 'Bad Request: can\'t parse entities: Unsupported start tag "unknown" at byte offset 13',
});

let fetchMock: Mock<typeof fetch>;

/**
 * Queues one Bot API answer.
 * @param status - HTTP status to answer with.
 * @param body - Response body.
 */
function answer(status: number, body = '{"ok":true}'): void {
  fetchMock.mockResolvedValueOnce(new Response(body, { status }));
}

/**
 * Reads every JSON body sent to the Bot API.
 * @returns Request bodies in send order.
 */
function sentBodies(): unknown[] {
  return fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)) as unknown);
}

describe('TelegramApiClient.sendHtmlMessage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  it('sends the message once as HTML when Telegram accepts it', async () => {
    answer(200);

    await new TelegramApiClient('token', '42').sendHtmlMessage('<b>hi</b>');

    expect(sentBodies()).toEqual([{ chat_id: '42', text: '<b>hi</b>', parse_mode: 'HTML' }]);
  });

  it('re-sends the message once as plain text when Telegram cannot parse its HTML', async () => {
    answer(400, PARSE_ERROR);
    answer(200);
    const keyboard = [[{ text: 'OK', callback_data: 'ok' }]];

    await new TelegramApiClient('token', '42').sendHtmlMessage('<b>x</b> <unknown> &amp;', keyboard);

    expect(sentBodies()[1]).toEqual({
      chat_id: '42', text: 'x <unknown> &', reply_markup: { inline_keyboard: keyboard },
    });
  });

  it('logs the fallback without the message text or the bot token', async () => {
    answer(400, PARSE_ERROR);
    answer(200);

    await new TelegramApiClient('secret-token', '42').sendHtmlMessage('<unknown> private words');

    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(mockLogger.warn.mock.calls);
    expect(logged).toContain('telegram-html-fallback');
    expect(logged).not.toContain('private words');
    expect(logged).not.toContain('secret-token');
  });

  it('throws when the plain-text retry fails too', async () => {
    answer(400, PARSE_ERROR);
    answer(500, 'down');

    const sending = new TelegramApiClient('token', '42').sendHtmlMessage('<unknown>');

    await expect(sending).rejects.toThrow(NetworkError);
    await expect(sending).rejects.toThrow('Telegram API error 500: down');
  });

  it('throws without a third send when Telegram rejects the plain-text retry too', async () => {
    answer(400, PARSE_ERROR);
    answer(400, PARSE_ERROR);

    const sending = new TelegramApiClient('token', '42').sendHtmlMessage('<unknown>');

    await expect(sending).rejects.toThrow(NetworkError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a lone high surrogate', 'cut \uD83D', 'cut \uFFFD'],
    ['a lone low surrogate', '\uDE00 cut', '\uFFFD cut'],
    ['a reversed surrogate pair', '\uDE00\uD83D', '\uFFFD\uFFFD'],
    ['a whole emoji', 'ok \uD83D\uDE00', 'ok \uD83D\uDE00'],
  ])('sends %s as text Telegram accepts as UTF-8', async (_label, text, sent) => {
    answer(200);

    await new TelegramApiClient('token', '42').sendHtmlMessage(text);

    expect(sentBodies()).toEqual([{ chat_id: '42', text: sent, parse_mode: 'HTML' }]);
  });

  it('replaces a lone surrogate in the plain-text retry too', async () => {
    answer(400, PARSE_ERROR);
    answer(200);

    await new TelegramApiClient('token', '42').sendHtmlMessage('<unknown> \uD83D');

    expect(sentBodies()[1]).toEqual({ chat_id: '42', text: '<unknown> \uFFFD' });
  });

  it.each([
    ['another 400 error', 400, '{"ok":false,"description":"Bad Request: chat not found"}'],
    ['parse-error text under a non-400 status', 500, PARSE_ERROR],
  ])('throws without a retry for %s', async (_label, status, body) => {
    answer(status, body);

    await expect(new TelegramApiClient('token', '42').sendHtmlMessage('hi')).rejects.toThrow(NetworkError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

/**
 * Builds the TypeError fetch throws when a request fails.
 * @param cause - Lower-level failure fetch reports as the cause.
 * @returns A `fetch failed` TypeError.
 */
function fetchFailed(cause: unknown): TypeError {
  return new TypeError('fetch failed', { cause });
}

/**
 * Builds an error carrying a Node or undici error code.
 * @param code - Error code, e.g. `ECONNRESET`.
 * @param syscall - System call that failed, if any.
 * @returns The coded error.
 */
function codedError(code: string, syscall?: string): Error {
  return Object.assign(new Error(code), { code, syscall });
}

/**
 * Builds an error whose cause chain loops back to itself.
 * @returns The self-caused error.
 */
function loopingCause(): Error {
  const error = new Error('loop');
  error.cause = error;
  return error;
}

/**
 * Captures the error fetch really throws when nothing listens on a port.
 * @param host - Address or host name to connect to.
 * @returns The rejection reason fetch produced.
 */
async function refusedConnection(host: string): Promise<unknown> {
  const server = createServer();
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  return await fetch(`http://${host}:${String(port)}/`).then(
    () => { throw new Error(`port ${String(port)} answered instead of refusing`); },
    (error: unknown) => error,
  );
}

const CONNECT_TIMEOUT = fetchFailed(codedError('UND_ERR_CONNECT_TIMEOUT'));
const COMMANDS = [{ command: 'help', description: 'Show help' }];

/** Failures where the request never reached Telegram, so a retry cannot duplicate it. */
const CONNECT_FAILURES: [string, unknown][] = [
  ['a connect timeout', CONNECT_TIMEOUT],
  ['a failed DNS lookup', fetchFailed(codedError('EAI_AGAIN', 'getaddrinfo'))],
  ['failed connects to every address', fetchFailed(Object.assign(
    new AggregateError([codedError('ETIMEDOUT', 'connect'), codedError('ENETUNREACH', 'connect')]),
    { code: 'ETIMEDOUT' },
  ))],
  ['a real refused connection to an address', await refusedConnection('127.0.0.1')],
  ['a real refused connection to a host name', await refusedConnection('localhost')],
];

/** Failures that may have reached Telegram, or are not network failures at all. */
const OTHER_FAILURES: [string, unknown][] = [
  ['a reset connection', fetchFailed(codedError('ECONNRESET', 'read'))],
  ['a closed socket', fetchFailed(codedError('UND_ERR_SOCKET'))],
  ['a headers timeout', fetchFailed(codedError('UND_ERR_HEADERS_TIMEOUT'))],
  ['a fetch failure without a cause', new TypeError('fetch failed')],
  ['an aborted request', new DOMException('This operation was aborted', 'AbortError')],
  ['an empty AggregateError', fetchFailed(new AggregateError([]))],
  // Node copies the first error's code onto the AggregateError.
  ['a reset on one of several addresses', fetchFailed(Object.assign(
    new AggregateError([codedError('UND_ERR_CONNECT_TIMEOUT'), codedError('ECONNRESET', 'read')]),
    { code: 'UND_ERR_CONNECT_TIMEOUT' },
  ))],
  ['a cause chain that loops', loopingCause()],
  ['a non-Error rejection', 'offline'],
];

describe('TelegramApiClient connect retries', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    ['sendHtmlMessage', (client: TelegramApiClient) => client.sendHtmlMessage('hi'),
      { chat_id: '42', text: 'hi', parse_mode: 'HTML' }],
    ['setMyCommands', (client: TelegramApiClient) => client.setMyCommands(COMMANDS),
      { commands: COMMANDS }],
  ])('%s sends the same request again 1 s and then 2 s after connect timeouts', async (_label, send, body) => {
    fetchMock.mockRejectedValueOnce(CONNECT_TIMEOUT).mockRejectedValueOnce(CONNECT_TIMEOUT);
    answer(200);

    const sending = send(new TelegramApiClient('token', '42'));
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);

    await expect(sending).resolves.toBeUndefined();
    expect(sentBodies()).toEqual([body, body, body]);
  });

  it('rejects with the last connect failure after three tries', async () => {
    const lastFailure = fetchFailed(codedError('UND_ERR_CONNECT_TIMEOUT'));
    fetchMock.mockRejectedValueOnce(CONNECT_TIMEOUT).mockRejectedValueOnce(CONNECT_TIMEOUT)
      .mockRejectedValueOnce(lastFailure);

    const rejection = expect(new TelegramApiClient('token', '42').sendHtmlMessage('hi')).rejects.toBe(lastFailure);
    await vi.runAllTimersAsync();

    await rejection;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each(CONNECT_FAILURES)('retries %s', async (_label, failure) => {
    fetchMock.mockRejectedValueOnce(failure);
    answer(200);

    const sending = new TelegramApiClient('token', '42').sendHtmlMessage('hi');
    await vi.runAllTimersAsync();

    await expect(sending).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(OTHER_FAILURES)('rejects without a retry on %s', async (_label, failure) => {
    fetchMock.mockRejectedValueOnce(failure);

    const rejection = expect(new TelegramApiClient('token', '42').sendHtmlMessage('hi')).rejects.toBe(failure);
    await vi.runAllTimersAsync();

    await rejection;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('warns before each retry without the bot token', async () => {
    fetchMock.mockRejectedValueOnce(CONNECT_TIMEOUT).mockRejectedValueOnce(CONNECT_TIMEOUT);
    answer(200);

    const sending = new TelegramApiClient('secret-token', '42').sendHtmlMessage('hi');
    await vi.runAllTimersAsync();
    await sending;

    expect(mockLogger.warn.mock.calls).toEqual([
      ['Could not connect to Telegram; trying again', { event: 'telegram-connect-retry', retryInMs: 1000 }],
      ['Could not connect to Telegram; trying again', { event: 'telegram-connect-retry', retryInMs: 2000 }],
    ]);
    expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toContain('secret-token');
  });
});
