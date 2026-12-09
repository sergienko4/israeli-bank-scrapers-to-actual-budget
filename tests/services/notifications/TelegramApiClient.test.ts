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

  it.each([
    ['another 400 error', 400, '{"ok":false,"description":"Bad Request: chat not found"}'],
    ['parse-error text under a non-400 status', 500, PARSE_ERROR],
  ])('throws without a retry for %s', async (_label, status, body) => {
    answer(status, body);

    await expect(new TelegramApiClient('token', '42').sendHtmlMessage('hi')).rejects.toThrow(NetworkError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
