import { describe, expect, it } from 'vitest';
import { entitySafeStart, truncateMessage } from '../../../src/Services/Notifications/TelegramHtml.js';

/** Telegram's per-message character cap. */
const LIMIT = 4096;
/** An `&` that does not start a complete entity — Telegram rejects the whole message. */
const BROKEN_ENTITY = /&(?!(?:lt|gt|amp|quot|#\d+|#x[\da-f]+);)/i;

/**
 * Counts how often a tag occurs in a message.
 * @param text - Message to scan.
 * @param tag - Literal tag, e.g. `<b>`.
 * @returns Number of occurrences.
 */
function countTag(text: string, tag: string): number {
  return text.split(tag).length - 1;
}

describe('truncateMessage', () => {
  it('cuts a long plain message after 4066 characters and marks it truncated', () => {
    const result = truncateMessage('x'.repeat(5000));

    expect(result).toBe(`${'x'.repeat(4066)}\n\n... (truncated)`);
  });

  it.each([0, 1, 2, 3, 4])('never ends inside an HTML entity (cut %i characters into it)', (depth) => {
    const result = truncateMessage(`${'x'.repeat(4066 - depth)}${'&lt;'.repeat(200)}`);

    expect(result).not.toMatch(BROKEN_ENTITY);
    expect(result.endsWith('\n\n... (truncated)')).toBe(true);
  });

  it('stays within 4096 characters after closing the tags the cut left open', () => {
    const text = `${'<b>'.repeat(10)}${'x'.repeat(5000)}${'</b>'.repeat(10)}`;

    const result = truncateMessage(text);

    expect(result.length).toBeLessThanOrEqual(LIMIT);
    expect(result.endsWith(`... (truncated)${'</b>'.repeat(10)}`)).toBe(true);
  });

  it('stays valid Telegram HTML wherever the cut lands', () => {
    const unit = '<b>a&amp;b</b> &lt;c&gt; ';
    for (let shift = 0; shift < unit.length; shift += 1) {
      const result = truncateMessage(`${'x'.repeat(shift)}${unit.repeat(200)}`);

      expect(result.length).toBeLessThanOrEqual(LIMIT);
      expect(result).not.toMatch(BROKEN_ENTITY);
      expect(countTag(result, '<b>')).toBe(countTag(result, '</b>'));
    }
  });
});

describe('entitySafeStart', () => {
  it.each([
    ['moves past the rest of an entity the start cuts', 'ab&amp;cd', 4, 7],
    ['keeps a start that cuts no entity', 'ab&amp;cd', 7, 7],
    ['keeps a start after an ampersand that opens no entity', 'AT&T rocks', 4, 4],
    ['ignores a word and semicolon that no ampersand opens', 'see note; ok', 4, 4],
  ])('%s', (_label, text, start, expected) => {
    expect(entitySafeStart(text, start)).toBe(expected);
  });
});
