import { describe, it, expect, vi, beforeEach } from 'vitest';
import WebhookNotifier from '../../../src/Services/Notifications/WebhookNotifier.js';
import { IBankMetrics, IImportSummary } from '../../../src/Services/MetricsService.js';
import escapeHtml from '../../../src/Utils/HtmlEscape.js';
import { fakeBankMetrics, fakeImportSummary } from '../../helpers/factories.js';
import { DISCORD_MARKUP, SLACK_LIVE, discordLive, discordShows, slackShows } from '../../helpers/WebhookDisplay.js';

const makeSummary = (overrides: Partial<IImportSummary> = {}): IImportSummary => ({
  totalBanks: 2, successfulBanks: 2, failedBanks: 0,
  totalTransactions: 5, totalDuplicates: 3, totalDuration: 10000,
  averageDuration: 5000, successRate: 100,
  banks: [{ bankName: 'discount', startTime: 0, status: 'success', transactionsImported: 5, transactionsSkipped: 3, accounts: [] }],
  ...overrides,
});

describe('WebhookNotifier', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
  });

  describe('plain format', () => {
    it('sends summary as JSON', async () => {
      const notifier = new WebhookNotifier({ url: 'https://example.com/hook', format: 'plain' });
      await notifier.sendSummary(makeSummary());
      expect(fetchMock).toHaveBeenCalledWith('https://example.com/hook', expect.objectContaining({ method: 'POST' }));
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.event).toBe('import_complete');
      expect(body.totalTransactions).toBe(5);
      expect(body.banks[0].name).toBe('discount');
    });

    it('sends error as JSON', async () => {
      const notifier = new WebhookNotifier({ url: 'https://example.com/hook', format: 'plain' });
      await notifier.sendError('Auth failed');
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.event).toBe('error');
      expect(body.message).toBe('Auth failed');
    });

    it('sends message as JSON', async () => {
      const notifier = new WebhookNotifier({ url: 'https://example.com/hook' }); // default plain
      await notifier.sendMessage('Hello');
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.event).toBe('message');
      expect(body.message).toBe('Hello');
    });
  });

  describe('slack format', () => {
    it('sends summary with Slack text', async () => {
      const notifier = new WebhookNotifier({ url: 'https://hooks.slack.com/test', format: 'slack' });
      await notifier.sendSummary(makeSummary());
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.text).toContain('*Import Summary*');
      expect(body.text).toContain('discount');
    });

    it('sends error with Slack formatting', async () => {
      const notifier = new WebhookNotifier({ url: 'https://hooks.slack.com/test', format: 'slack' });
      await notifier.sendError('Failed');
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.text).toContain('*Import Failed*');
    });
  });

  describe('discord format', () => {
    it('sends summary with Discord content', async () => {
      const notifier = new WebhookNotifier({ url: 'https://discord.com/api/webhooks/test', format: 'discord' });
      await notifier.sendSummary(makeSummary());
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.content).toContain('**Import Summary**');
      expect(body.content).toContain('discount');
    });

    it('sends error with Discord formatting', async () => {
      const notifier = new WebhookNotifier({ url: 'https://discord.com/api/webhooks/test', format: 'discord' });
      await notifier.sendError('Auth failed');
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.content).toContain('**Import Failed**');
    });

    it('sends message with Discord content', async () => {
      const notifier = new WebhookNotifier({ url: 'https://discord.com/api/webhooks/test', format: 'discord' });
      await notifier.sendMessage('Hello');
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.content).toBe('Hello');
    });
  });

  describe('slack format messages', () => {
    it('sends message with Slack text', async () => {
      const notifier = new WebhookNotifier({ url: 'https://hooks.slack.com/test', format: 'slack' });
      await notifier.sendMessage('Hello');
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.text).toBe('Hello');
    });
  });

  describe('slackBankLine edge cases', () => {
    it('slack: shows ⚠️ and ❌ bank + duration + error for failed banks', async () => {
      const notifier = new WebhookNotifier({ url: 'https://hooks.slack.com/test', format: 'slack' });
      const failSummary = makeSummary({
        failedBanks: 1, successfulBanks: 1,
        banks: [
          { bankName: 'discount', startTime: 0, endTime: 5000, duration: 5000, status: 'success', transactionsImported: 3, transactionsSkipped: 0, accounts: [] },
          { bankName: 'leumi', startTime: 0, endTime: 3000, duration: 3000, status: 'failure', error: 'Auth failed', transactionsImported: 0, transactionsSkipped: 0, accounts: [] }
        ]
      });
      await notifier.sendSummary(failSummary);
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.text).toContain('⚠️');
      expect(body.text).toContain('❌ leumi');
      expect(body.text).toContain('Auth failed');
      expect(body.text).toContain('5.0s');
    });

    it('discord: shows ⚠️ and ❌ bank for failed banks', async () => {
      const notifier = new WebhookNotifier({ url: 'https://discord.com/api/webhooks/test', format: 'discord' });
      const failSummary = makeSummary({
        failedBanks: 1,
        banks: [{ bankName: 'leumi', startTime: 0, endTime: 3000, duration: 3000, status: 'failure', error: 'Timeout', transactionsImported: 0, transactionsSkipped: 0, accounts: [] }]
      });
      await notifier.sendSummary(failSummary);
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.content).toContain('⚠️');
      expect(body.content).toContain('❌ leumi');
      expect(body.content).toContain('Timeout');
    });

    it('slack: renders 0.0s for a bank with 0ms duration (valid 0 not omitted)', async () => {
      const notifier = new WebhookNotifier({ url: 'https://hooks.slack.com/test', format: 'slack' });
      const zeroDur = makeSummary({
        banks: [{ bankName: 'discount', startTime: 0, endTime: 0, duration: 0, status: 'success', transactionsImported: 5, transactionsSkipped: 0, accounts: [] }]
      });
      await notifier.sendSummary(zeroDur);
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.text).toContain('discount');
      expect(body.text).toContain('0.0s');
    });
  });

  describe('untrusted text', () => {
    /** Every printable ASCII character, so every Slack and Discord markup character. */
    const ASCII = Array.from({ length: 95 }, (_, i) => String.fromCodePoint(32 + i)).join('');
    const failedBank = (): IBankMetrics => fakeBankMetrics({
      bankName: ASCII, status: 'failure', error: ASCII, transactionsImported: 0, duration: 3000,
    });
    const hook = (format: 'slack' | 'discord' | 'plain'): WebhookNotifier =>
      new WebhookNotifier({ url: 'https://example.com/hook', format });

    /**
     * Parses the JSON body of the first webhook request.
     * @returns The request body.
     */
    function sentBody(): { text: string; content: string; message: string; allowed_mentions?: unknown } {
      return JSON.parse(fetchMock.mock.calls[0][1].body);
    }

    describe('slack', () => {
      it('shows a bank name and error as written and keeps its own markup', async () => {
        await hook('slack').sendSummary(fakeImportSummary({ banks: [failedBank()] }));
        const [header, , line] = sentBody().text.split('\n');
        expect(header).toBe('✅ *Import Summary*');
        expect(slackShows(line)).toBe(`❌ ${ASCII}: 0 txns 3.0s — ${ASCII}`);
        expect(line).not.toMatch(SLACK_LIVE);
      });

      it('shows an error as written', async () => {
        await hook('slack').sendError(ASCII);
        const [title, detail] = sentBody().text.split('\n');
        expect(title).toBe('🚨 *Import Failed*');
        expect(slackShows(detail)).toBe(ASCII);
        expect(detail).not.toMatch(SLACK_LIVE);
      });

      it('shows a Telegram HTML message as Telegram does', async () => {
        await hook('slack').sendMessage(`<b>Leumi</b> ${escapeHtml(ASCII)}`);
        const { text } = sentBody();
        expect(slackShows(text)).toBe(`Leumi ${ASCII}`);
        expect(text).not.toMatch(SLACK_LIVE);
      });

      it.each([
        ['raw', '<!channel> <https://e.co|Bank> &'],
        ['HTML-escaped', '&lt;!channel&gt; &lt;https://e.co|Bank&gt; &amp;'],
      ])('escapes %s mentions and links in a message', async (_kind, text) => {
        await hook('slack').sendMessage(text);
        expect(sentBody().text).toBe('&lt;!channel&gt; &lt;https://e.co|Bank&gt; &amp;');
      });
    });

    describe('discord', () => {
      it.each([
        ['summary', (n: WebhookNotifier): Promise<void> => n.sendSummary(fakeImportSummary())],
        ['error', (n: WebhookNotifier): Promise<void> => n.sendError('<@42> @everyone')],
        ['message', (n: WebhookNotifier): Promise<void> => n.sendMessage('&lt;@42&gt; @everyone')],
      ])('lets a %s ping no one', async (_kind, send) => {
        await send(hook('discord'));
        expect(sentBody().allowed_mentions).toEqual({ parse: [] });
      });

      it('shows a bank name and error as written and keeps its own markup', async () => {
        await hook('discord').sendSummary(fakeImportSummary({ banks: [failedBank()] }));
        const [header, , line] = sentBody().content.split('\n');
        expect(header).toBe('✅ **Import Summary**');
        expect(discordShows(line)).toBe(`❌ ${ASCII}: 0 txns 3.0s — ${ASCII}`);
        expect(discordLive(line)).not.toMatch(DISCORD_MARKUP);
      });

      it('shows an error as written', async () => {
        await hook('discord').sendError(ASCII);
        const [title, detail] = sentBody().content.split('\n');
        expect(title).toBe('🚨 **Import Failed**');
        expect(discordShows(detail)).toBe(ASCII);
        expect(discordLive(detail)).not.toMatch(DISCORD_MARKUP);
      });

      it('shows a Telegram HTML message as Telegram does', async () => {
        await hook('discord').sendMessage(`<b>Leumi</b> ${escapeHtml(ASCII)}`);
        const { content } = sentBody();
        expect(discordShows(content)).toBe(`Leumi ${ASCII}`);
        expect(discordLive(content)).not.toMatch(DISCORD_MARKUP);
      });

      it.each([
        ['raw', '<@42> [Bank](https://e.co) &'],
        ['HTML-escaped', '&lt;@42&gt; [Bank](https://e.co) &amp;'],
      ])('escapes %s mentions and masked links in a message', async (_kind, text) => {
        await hook('discord').sendMessage(text);
        expect(sentBody().content).toBe(String.raw`\<@42\> \[Bank\]\(https://e.co\) &`);
      });
    });

    it.each([
      ['message', (n: WebhookNotifier): Promise<void> => n.sendMessage(ASCII)],
      ['error', (n: WebhookNotifier): Promise<void> => n.sendError(ASCII)],
    ])('sends a plain %s unchanged', async (_kind, send) => {
      await send(hook('plain'));
      expect(sentBody().message).toBe(ASCII);
    });
  });

  describe('error handling', () => {
    it('throws on non-ok response', async () => {
      fetchMock.mockResolvedValue({ ok: false, status: 500, text: () => Promise.resolve('Server error') });
      const notifier = new WebhookNotifier({ url: 'https://example.com/hook' });
      await expect(notifier.sendSummary(makeSummary())).rejects.toThrow('Webhook error 500');
    });
  });
});
