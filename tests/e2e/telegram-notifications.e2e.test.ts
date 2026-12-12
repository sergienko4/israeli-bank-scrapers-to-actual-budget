import { describe, it, expect, afterEach } from 'vitest';
import TelegramNotifier from '../../src/Services/Notifications/TelegramNotifier.js';
import { createTestSummary } from './helpers/testData.js';
import {
  HAS_TELEGRAM, getTelegramConfig,
  getMyCommands, rateLimitDelay, createMessageCollector, cleanupMessages,
} from './helpers/telegramHelpers.js';

const collector = createMessageCollector();

describe.runIf(HAS_TELEGRAM)('Telegram Notifications E2E', () => {
  const config = HAS_TELEGRAM ? getTelegramConfig() : { botToken: '', chatId: '' };

  afterEach(async () => { await cleanupMessages(collector, config); });

  it('delivers compact format summary to real Telegram', async () => {
    collector.startCapturing();
    const notifier = new TelegramNotifier({ ...config, messageFormat: 'compact' });
    const summary = createTestSummary();

    await expect(notifier.sendSummary(summary)).resolves.not.toThrow();
    expect(collector.messageIds.length).toBeGreaterThan(0);
  });

  it('delivers ledger format summary to real Telegram', async () => {
    collector.startCapturing();
    const notifier = new TelegramNotifier({ ...config, messageFormat: 'ledger' });
    const summary = createTestSummary();

    await expect(notifier.sendSummary(summary)).resolves.not.toThrow();
    expect(collector.messageIds.length).toBeGreaterThan(0);
  });

  it('delivers emoji format summary to real Telegram', async () => {
    collector.startCapturing();
    const notifier = new TelegramNotifier({ ...config, messageFormat: 'emoji' });
    const summary = createTestSummary();

    await expect(notifier.sendSummary(summary)).resolves.not.toThrow();
    expect(collector.messageIds.length).toBeGreaterThan(0);
  });

  it('delivers summary (default) format to real Telegram', async () => {
    collector.startCapturing();
    const notifier = new TelegramNotifier({ ...config, messageFormat: 'summary' });
    const summary = createTestSummary();

    await expect(notifier.sendSummary(summary)).resolves.not.toThrow();
    expect(collector.messageIds.length).toBeGreaterThan(0);
  });

  it('delivers error message to real Telegram', async () => {
    collector.startCapturing();
    const notifier = new TelegramNotifier(config);

    await expect(notifier.sendError('E2E test error message <b>bold</b>')).resolves.not.toThrow();
    expect(collector.messageIds.length).toBeGreaterThan(0);
  });

  it('re-sends a message Telegram cannot parse as plain text', async () => {
    collector.startCapturing();
    const notifier = new TelegramNotifier(config);
    const text = 'E2E fallback <unknown> tag';

    await notifier.sendMessage(text);

    expect(collector.sentTexts).toEqual([text, text]);
    expect(collector.messageIds).toHaveLength(1);
  });

  it('delivers a message cut inside an emoji', async () => {
    collector.startCapturing();
    const notifier = new TelegramNotifier(config);

    await notifier.sendMessage('E2E cut emoji \uD83D');

    expect(collector.sentTexts).toEqual(['E2E cut emoji \uFFFD']);
    expect(collector.messageIds).toHaveLength(1);
  });

  it('delivers a message after the first connection attempt times out', async () => {
    collector.startCapturing();
    const capturingFetch = globalThis.fetch;
    const connectTimeout = new TypeError('fetch failed', {
      cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
    });
    let sendAttempts = 0;
    globalThis.fetch = async (input, init) => {
      const isSend = String(input).includes('/sendMessage');
      if (isSend) sendAttempts += 1;
      if (isSend && sendAttempts === 1) throw connectTimeout;
      return await capturingFetch(input, init);
    };
    const text = 'E2E connect retry';

    await new TelegramNotifier(config).sendMessage(text);

    // The real network may also fail to connect, which takes the third try.
    expect(sendAttempts).toBeGreaterThanOrEqual(2);
    expect(sendAttempts).toBeLessThanOrEqual(3);
    expect(collector.sentTexts).toEqual([text]);
    expect(collector.messageIds).toHaveLength(1);
  });

  it('registers and verifies bot commands', async () => {
    const notifier = new TelegramNotifier(config);
    await notifier.registerCommands();
    await rateLimitDelay();

    const commands = await getMyCommands(config.botToken);
    const commandNames = commands.map(c => c.command);

    expect(commandNames).toContain('scan');
    expect(commandNames).toContain('status');
    expect(commandNames).toContain('logs');
    expect(commandNames).toContain('help');
  });
});
