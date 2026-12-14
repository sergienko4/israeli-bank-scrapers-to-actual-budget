import { describe, it, expect } from 'vitest';
import { checkNotificationsOffline } from '../../src/Config/Validators/NotificationsOfflineChecker.js';

const WEBHOOK_URL = 'https://hooks.slack.com/services/SECRETVALUE';

describe('SEC-01 webhook URL masking in offline results', () => {
  it('does not echo the URL in the pass message', () => {
    const results = checkNotificationsOffline({
      enabled: true,
      webhook: { url: WEBHOOK_URL, format: 'slack' },
    });
    const message = results.map(r => r.message).join('\n');
    expect(message).not.toContain(WEBHOOK_URL);
    expect(message).not.toContain('SECRETVALUE');
  });

  it('does not echo the URL in the invalid-scheme failure', () => {
    const bad = 'ftp://hooks.slack.com/services/SECRETVALUE';
    const results = checkNotificationsOffline({
      enabled: true,
      webhook: { url: bad, format: 'slack' },
    });
    const message = results.map(r => r.message).join('\n');
    expect(message).toContain('Invalid webhook url format');
    expect(message).not.toContain(bad);
    expect(message).not.toContain('SECRETVALUE');
  });
});

describe('Telegram allowedUserIds offline check', () => {
  const telegram = { botToken: '123456789:ABCdef', chatId: '-100123' };

  it('fails an entry that is not a user id, without echoing it', () => {
    const results = checkNotificationsOffline({
      enabled: true,
      telegram: { ...telegram, allowedUserIds: [111_111, '@alice_cohen'] },
    });
    const allowlist = results.find(r => r.check === 'telegram.allowedUserIds');
    expect(allowlist?.status).toBe('fail');
    expect(allowlist?.message).toContain('entry 2 is not a numeric user id');
    expect(allowlist?.message).not.toContain('alice_cohen');
  });

  it('checks the list even when notifications are disabled', () => {
    const results = checkNotificationsOffline({
      enabled: false,
      telegram: { botToken: '', chatId: '', allowedUserIds: [''] },
    });
    expect(results).toEqual([
      expect.objectContaining({ status: 'fail', check: 'telegram.allowedUserIds' }),
    ]);
  });

  it('reports nothing for a valid list while notifications are disabled', () => {
    const results = checkNotificationsOffline({
      enabled: false,
      telegram: { ...telegram, allowedUserIds: [111_111] },
    });
    expect(results).toEqual([]);
  });

  it('passes a list of numeric user ids', () => {
    const results = checkNotificationsOffline({
      enabled: true,
      telegram: { ...telegram, allowedUserIds: [111_111, '222222'] },
    });
    expect(results.find(r => r.check === 'telegram.allowedUserIds')?.status).toBe('pass');
  });
});
