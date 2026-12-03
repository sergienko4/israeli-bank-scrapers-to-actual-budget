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
    expect(message).toContain('Invalid webhook URL');
    expect(message).not.toContain(bad);
    expect(message).not.toContain('SECRETVALUE');
  });
});
