import { describe, it, expect, vi, afterEach } from 'vitest';
import { checkWebhookUrl } from '../../src/Config/Validators/ConfigOnlineChecker.js';

const URL = 'https://hooks.slack.com/services/SECRETVALUE';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('SEC-01 webhook online check masking', () => {
  it('does not echo the webhook URL when fetch fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(`failed ${URL}`)));
    const result = await checkWebhookUrl(URL);
    expect(result.status).toBe('fail');
    expect(result.message).not.toContain(URL);
    expect(result.message).not.toContain('SECRETVALUE');
  });

  it('does not echo a suffix after a malformed URL containing whitespace', async () => {
    const malformed = `${URL} SUFFIXSECRET`;
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(`failed ${malformed}`)));
    const result = await checkWebhookUrl(malformed);
    expect(result.status).toBe('fail');
    expect(result.message).not.toContain('SUFFIXSECRET');
  });

  it('does not echo a scheme-less endpoint from a parse error', async () => {
    const malformed = 'hooks.slack.com/services/SUFFIXSECRET';
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(`failed ${malformed}`)));
    const result = await checkWebhookUrl(malformed);
    expect(result.status).toBe('fail');
    expect(result.message).not.toContain('SUFFIXSECRET');
  });
});
