/**
 * Telegram command replies that carry outside text — bank names, errors, log
 * lines, validator and watch reports — must reach the Bot API escaped, so
 * Telegram shows the text instead of parsing it as markup.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import type { IAuditLog } from '../../src/Services/AuditLogService.js';
import type { ImportMediator } from '../../src/Services/ImportMediator.js';
import TelegramNotifier from '../../src/Services/Notifications/TelegramNotifier.js';
import {
  type ICommandHandlerOptions, TelegramCommandHandler,
} from '../../src/Services/TelegramCommandHandler.js';
import { succeed } from '../../src/Types/Index.js';
import { fakeBatchResult } from '../helpers/factories.js';

const { mockGetRecent } = vi.hoisted(() => ({ mockGetRecent: vi.fn<(count: number) => string[]>() }));

vi.mock('../../src/Logger/Index.js', () => ({
  getLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  createLogger: vi.fn(),
  getLogBuffer: vi.fn().mockReturnValue({ isEnabled: () => false }),
  LogFileReader: vi.fn().mockImplementation(function() { return { getRecent: mockGetRecent }; }),
  deriveLogFormat: vi.fn().mockReturnValue('words'),
}));

/** Markup an outside source could place in a bank error, log line or report. */
const MARKUP = 'a<b>&<a href="https://evil.example">x</a>';
/** {@link MARKUP} as Telegram must receive it. */
const ESCAPED = 'a&lt;b&gt;&amp;&lt;a href="https://evil.example"&gt;x&lt;/a&gt;';
/** Tags the replies themselves use. */
const OWN_TAGS = /<\/?(?:b|pre|code)>/g;

let fetchMock: Mock<typeof fetch>;

/**
 * Reads the text of every message sent to the Bot API.
 * @returns Sent message texts in send order.
 */
function sentTexts(): string[] {
  return fetchMock.mock.calls.map(([, init]) => (JSON.parse(String(init?.body)) as { text: string }).text);
}

/**
 * Asserts a sent message holds no markup besides the reply's own tags and
 * that every `&` starts an entity.
 * @param text - Message text sent to Telegram.
 */
function expectOnlyOwnMarkup(text: string): void {
  const outside = text.replaceAll(OWN_TAGS, '');
  expect(outside).not.toMatch(/[<>]/);
  expect(outside).not.toMatch(/&(?!(?:lt|gt|amp|quot);)/);
}

/**
 * Builds a mediator whose imports finish at once without failures.
 * @returns Mediator stand-in.
 */
function createMediator(): ImportMediator {
  return {
    requestImport: vi.fn().mockReturnValue('batch-1'),
    waitForBatch: vi.fn().mockResolvedValue(fakeBatchResult({
      batchId: 'batch-1', source: 'telegram', jobs: [], totalDurationMs: 5, successCount: 1, failureCount: 0,
    })),
    isImporting: vi.fn().mockReturnValue(false),
    getLastResult: vi.fn().mockReturnValue(null),
    getLastRunTime: vi.fn().mockReturnValue(null),
    setPoller: vi.fn(),
  } as unknown as ImportMediator;
}

/**
 * Builds a handler that replies through a real notifier.
 * @param opts - Handler options to add.
 * @returns Command handler.
 */
function createHandler(opts: Partial<ICommandHandlerOptions> = {}): TelegramCommandHandler {
  const notifier = new TelegramNotifier({ botToken: 'token', chatId: '42' });
  return new TelegramCommandHandler({ mediator: createMediator(), notifier, ...opts });
}

describe('Telegram command replies escape outside text', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock = vi.fn<typeof fetch>().mockImplementation(() => Promise.resolve(new Response('{"ok":true}')));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  it('/logs escapes log lines so none can close the <pre> block', async () => {
    mockGetRecent.mockReturnValue([`INFO  ${MARKUP}`, '</pre><a href="https://evil.example">x</a><pre>']);

    await createHandler().handle('/logs');

    expect(sentTexts()).toEqual([
      `📋 <b>Recent Logs</b> (2 entries)\n\n<pre>INFO  ${ESCAPED}\n`
      + '&lt;/pre&gt;&lt;a href="https://evil.example"&gt;x&lt;/a&gt;&lt;pre&gt;</pre>',
    ]);
  });

  it('/check_config escapes the validator report', async () => {
    const runValidate = vi.fn().mockResolvedValue('[FAIL] banks.discount.password: expected <string> & non-empty');

    await createHandler({ runValidate }).handle('/check_config');

    expect(sentTexts().at(-1)).toBe('<pre>[FAIL] banks.discount.password: expected &lt;string&gt; &amp; non-empty</pre>');
  });

  it('/check_config escapes the validation error', async () => {
    const runValidate = vi.fn().mockRejectedValue(new Error(MARKUP));

    await createHandler({ runValidate }).handle('/check_config');

    expect(sentTexts().at(-1)).toBe(`❌ Validation error: ${ESCAPED}`);
  });

  it('/watch escapes the watch report', async () => {
    const runWatch = vi.fn().mockResolvedValue(MARKUP);

    await createHandler({ runWatch }).handle('/watch');

    expect(sentTexts().at(-1)).toBe(ESCAPED);
  });

  it('/watch escapes the watch error', async () => {
    const runWatch = vi.fn().mockRejectedValue(new Error(MARKUP));

    await createHandler({ runWatch }).handle('/watch');

    expect(sentTexts().at(-1)).toBe(`❌ Watch error: ${ESCAPED}`);
  });

  it('/scan escapes an unknown bank name the user typed and the configured names', async () => {
    await createHandler({ getBankNames: () => ['discount', 'a&b'] }).handle('/scan <i>x</i>');

    expect(sentTexts()).toEqual([
      '❌ Unknown bank: "&lt;i&gt;x&lt;/i&gt;". Available: discount, a&amp;b',
    ]);
  });

  it('/retry escapes the failed bank names it retries', async () => {
    const auditLog: IAuditLog = {
      record: vi.fn<IAuditLog['record']>(),
      getRecent: vi.fn<IAuditLog['getRecent']>().mockReturnValue(succeed([])),
      getLastFailedBanks: vi.fn<IAuditLog['getLastFailedBanks']>().mockReturnValue(succeed(['<b>x</b>'])),
      getConsecutiveFailures: vi.fn<IAuditLog['getConsecutiveFailures']>().mockReturnValue(succeed(0)),
    };

    await createHandler({ auditLog }).handle('/retry');

    expect(sentTexts().slice(0, 2)).toEqual([
      '🔄 Retrying 1 failed bank(s): &lt;b&gt;x&lt;/b&gt;...',
      '⏳ Starting import... (&lt;b&gt;x&lt;/b&gt;)',
    ]);
    for (const text of sentTexts()) expectOnlyOwnMarkup(text);
  });
});
