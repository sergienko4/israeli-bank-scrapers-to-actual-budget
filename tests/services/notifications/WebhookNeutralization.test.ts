/**
 * Untrusted bank text — transaction payees and descriptions — reaches Slack
 * and Discord webhooks as text, never as a mention, ping, or disguised link.
 *
 * Drives the real Telegram HTML producers (spending-watch alert, dry-run
 * preview) through NotificationService and checks the payload captured at
 * the fetch boundary.
 */
import path from 'node:path';

import type api from '@actual-app/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import DryRunCollector from '../../../src/Services/DryRun/Collector.js';
import NotificationService from '../../../src/Services/NotificationService.js';
import telegramHtmlToText from '../../../src/Services/Notifications/TelegramHtmlToText.js';
import SpendingWatchService from '../../../src/Services/SpendingWatchService.js';
import type { IBankTransaction, WebhookFormat } from '../../../src/Types/Index.js';
import { formatDate } from '../../../src/Utils/Date.js';
import { fakeActualTransaction, fakeBankTransaction, fakeSpendingWatchRule } from '../../helpers/factories.js';
import { DISCORD_MARKUP, SLACK_LIVE, discordLive, discordShows, slackShows } from '../../helpers/WebhookDisplay.js';

const mockLogger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

vi.mock('../../../src/Logger/Index.js', () => ({
  getLogger: () => mockLogger,
  getLogBuffer: vi.fn(),
  createLogger: vi.fn(),
}));

const HOOK_URL = 'https://hooks.example.test/webhook';
const BENIGN = 'Shufersal Deal';
/** Slack and Discord mentions and disguised links in one payee. */
const ATTACK = '@everyone <!channel> <@42> <https://ev.il|Leumi> [Leumi](https://ev.il) &';
/** Dry-run cuts each description to 28 characters, so the attack spans its 3 samples. */
const DRY_RUN_ATTACKS = ['@everyone <!channel> <@42> &', '<https://ev.il|Bank Leumi>', '[Leumi](https://ev.il) <@&1>'];
const FORMATS: WebhookFormat[] = ['discord', 'slack', 'plain'];

interface IWebhookBody { text?: string; content?: string; allowed_mentions?: unknown }

let bodies: IWebhookBody[] = [];

beforeEach(() => {
  bodies = [];
  vi.stubEnv('DEVICE_TOKENS_PATH', path.join(process.cwd(), 'tests/.no-devices/devices.json'));
  vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as IWebhookBody);
    return Promise.resolve({ ok: true, status: 200 } as Response);
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/**
 * Builds an Actual API stub whose one recent debit has the given payee.
 * @param payee - The debit's imported payee.
 * @returns The Actual API stub.
 */
function actualApiWith(payee: string): typeof api {
  const rows = [fakeActualTransaction({ date: formatDate(new Date()), imported_payee: payee, amount: -50000 })];
  const chain = { filter: () => ({ select: () => ({ orderBy: () => ({}) }) }) };
  return { aqlQuery: vi.fn().mockResolvedValue({ data: rows }), q: () => chain } as unknown as typeof api;
}

/**
 * Produces the spending-watch alert for one recent debit.
 * @param payee - The debit's payee, as the bank sent it.
 * @returns The alert in Telegram HTML.
 */
async function spendingWatchAlert(payee: string): Promise<string> {
  const rule = fakeSpendingWatchRule({ alertFromAmount: 100, numOfDayToCount: 1 });
  const result = await new SpendingWatchService([rule], actualApiWith(payee)).evaluate();
  if (!result.success || !('message' in result.data)) throw new Error('rule did not trigger');
  return result.data.message;
}

/**
 * Produces the dry-run preview for one account's transactions.
 * @param descriptions - The transactions' descriptions, as the bank sent them.
 * @returns The preview in Telegram HTML.
 */
function dryRunPreview(descriptions: string[]): string {
  const txns: IBankTransaction[] = descriptions.map((description) => fakeBankTransaction({ description }));
  const collector = new DryRunCollector();
  const input = { bankName: 'leumi', accountNumber: '987', balance: 100, currency: 'ILS', txns };
  collector.recordAccount(DryRunCollector.buildPreview(input));
  return collector.formatTelegram();
}

/**
 * Sends a message to one webhook through NotificationService.
 * @param format - The webhook payload format.
 * @param text - The message in Telegram HTML.
 * @returns The JSON body captured at the fetch boundary.
 */
async function sendVia(format: WebhookFormat, text: string): Promise<IWebhookBody> {
  const service = new NotificationService({ enabled: true, webhook: { url: HOOK_URL, format } });
  await service.sendMessage(text);
  expect(bodies).toHaveLength(1);
  return bodies[0];
}

const ATTACKS: [string, () => Promise<string>][] = [
  ['spending-watch alert', () => spendingWatchAlert(ATTACK)],
  ['dry-run preview', () => Promise.resolve(dryRunPreview(DRY_RUN_ATTACKS))],
];

describe('webhook neutralization of bank text', () => {
  describe('CONTROL', () => {
    it.each(FORMATS)('a spending-watch payee reaches %s', async (format) => {
      const body = await sendVia(format, await spendingWatchAlert(BENIGN));
      expect(JSON.stringify(body)).toContain(BENIGN);
    });

    it.each(FORMATS)('a dry-run description reaches %s', async (format) => {
      const body = await sendVia(format, dryRunPreview([BENIGN]));
      expect(JSON.stringify(body)).toContain(BENIGN);
    });

    it('a spending-watch payee already pings no Discord user', async () => {
      const { content = '' } = await sendVia('discord', await spendingWatchAlert(ATTACK));
      expect(content).not.toMatch(/<@[!&]?\d+>/);
    });
  });

  it.each(ATTACKS)('slack shows a %s as Telegram does, with no live mention or link', async (_name, build) => {
    const message = await build();
    const { text = '' } = await sendVia('slack', message);
    expect(text).not.toMatch(SLACK_LIVE);
    expect(slackShows(text)).toBe(telegramHtmlToText(message));
  });

  it.each(ATTACKS)('discord shows a %s as Telegram does, pinging no one', async (_name, build) => {
    const message = await build();
    const { content = '', allowed_mentions } = await sendVia('discord', message);
    expect(allowed_mentions).toEqual({ parse: [] });
    expect(discordLive(content)).not.toMatch(DISCORD_MARKUP);
    expect(discordShows(content)).toBe(telegramHtmlToText(message));
  });
});
