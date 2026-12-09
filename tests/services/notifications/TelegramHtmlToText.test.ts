import { describe, expect, it } from 'vitest';
import telegramHtmlToText from '../../../src/Services/Notifications/TelegramHtmlToText.js';

describe('telegramHtmlToText', () => {
  it('drops Telegram formatting tags and keeps their text', () => {
    const html = [
      '<b>Bank</b> <I>x</I> <a href="https://a.example">link</a>',
      '<pre><code class="x">c</code></pre> <tg-time unix="1" format="t">now</tg-time>',
    ].join(' ');

    expect(telegramHtmlToText(html)).toBe('Bank x link c now');
  });

  it('keeps a tag Telegram does not support as literal text', () => {
    expect(telegramHtmlToText('E2E fallback <unknown> tag')).toBe('E2E fallback <unknown> tag');
  });

  it('decodes the entities Telegram supports', () => {
    const html = 'a &lt;b&gt; &amp; &quot;q&quot; &#39;s&#39; &#8362; &#x20AA;';

    expect(telegramHtmlToText(html)).toBe('a <b> & "q" \'s\' ₪ ₪');
  });

  it.each([
    ['&amp;lt;b&amp;gt;', '&lt;b&gt;'],
    ['&#38;amp; &#x26;amp;', '&amp; &amp;'],
    ['&<b></b>lt;', '&lt;'],
  ])('decodes %s in one pass, as Telegram does', (html, text) => {
    expect(telegramHtmlToText(html)).toBe(text);
  });

  it.each([
    ['an unknown or overlong entity', '&nbsp; &#99999999999; &#x1234567;'],
    ['code point 0', '&#0; &#x0;'],
    ['U+10FFFF and above', '&#x10FFFF; &#1114111; &#1114112; &#x110000;'],
    ['an upper-case named entity', '&LT; &GT; &QUOT; &AMP;'],
  ])('keeps %s as written, as Telegram does', (_label, html) => {
    expect(telegramHtmlToText(html)).toBe(html);
  });

  it('keeps a surrogate entity as written, since Telegram cannot show it', () => {
    const html = '&#xD800; &#55296; &#xDFFF; &#57343;';

    expect(telegramHtmlToText(html)).toBe(html);
  });

  it('decodes code points at the edges of the ranges Telegram decodes', () => {
    const html = '&#1;&#xD7FF;&#xE000;&#x10FFFE;&#X41;&#x4a;&#x4A;';

    expect(telegramHtmlToText(html)).toBe('\u0001\uD7FF\uE000\u{10FFFE}AJJ');
  });
});
