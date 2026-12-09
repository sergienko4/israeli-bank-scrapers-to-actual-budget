import { describe, expect, it } from 'vitest';
import telegramHtmlToText from '../../../src/Services/Notifications/TelegramHtmlToText.js';

describe('telegramHtmlToText', () => {
  it('drops Telegram formatting tags and keeps their text', () => {
    const html = '<b>Bank</b> <i>x</i> <a href="https://a.example">link</a> <pre><code class="x">c</code></pre>';

    expect(telegramHtmlToText(html)).toBe('Bank x link c');
  });

  it('keeps a tag Telegram does not support as literal text', () => {
    expect(telegramHtmlToText('E2E fallback <unknown> tag')).toBe('E2E fallback <unknown> tag');
  });

  it('decodes the entities Telegram supports', () => {
    const html = 'a &lt;b&gt; &amp; &quot;q&quot; &#39;s&#39; &#8362; &#x20AA;';

    expect(telegramHtmlToText(html)).toBe('a <b> & "q" \'s\' ₪ ₪');
  });

  it('decodes &amp; last so escaped entity text stays readable', () => {
    expect(telegramHtmlToText('&amp;lt;b&amp;gt;')).toBe('&lt;b&gt;');
  });

  it('leaves unknown entities and out-of-range code points as they are', () => {
    const html = '&nbsp; &#1114112; &#x110000; &#99999999999;';

    expect(telegramHtmlToText(html)).toBe(html);
  });
});
