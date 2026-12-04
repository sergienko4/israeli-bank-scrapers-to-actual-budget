import { describe, it, expect, vi, afterEach } from 'vitest';
import { checkTelegramToken } from '../../src/Config/Validators/ConfigOnlineChecker.js';

const TOKEN = '123456789:AAFsecretTokenValue_1234567890';
const URL = `https://api.telegram.org/bot${TOKEN}/getMe`;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('SEC-06 Telegram token masking', () => {
  it('does not echo the bot token or getMe URL on failure', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(`failed ${URL}`)));
    const result = await checkTelegramToken({ botToken: TOKEN, chatId: '-100123' });
    expect(result.status).toBe('fail');
    expect(result.message).not.toContain(TOKEN);
    expect(result.message).not.toContain(URL);
    expect(result.message).not.toContain('AAFsecretTokenValue');
  });

  it('does not echo a path-only bot token without a leading word boundary', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(
      new Error(`failed /bot${TOKEN}/getMe`),
    ));
    const result = await checkTelegramToken({ botToken: TOKEN, chatId: '-100123' });
    expect(result.status).toBe('fail');
    expect(result.message).not.toContain(TOKEN);
    expect(result.message).not.toContain('AAFsecretTokenValue');
  });
});
