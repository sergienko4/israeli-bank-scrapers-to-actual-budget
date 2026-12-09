/**
 * TelegramHtmlToText — turns Telegram HTML into the plain text it displays.
 *
 * Used when Telegram cannot parse a message's HTML: the message is re-sent
 * without a parse mode, so its formatting tags are dropped and its entities
 * decoded first.
 */

/** Single-letter tags Telegram's HTML parse mode supports. */
const SHORT_TAGS = 'abisu';
/** Longer tags Telegram's HTML parse mode supports. */
const LONG_TAGS = [
  'strong', 'em', 'ins', 'strike', 'del', 'code', 'pre', 'blockquote',
  'tg-spoiler', 'tg-emoji', 'span',
];
const TAG_NAME = String.raw`(?:[${SHORT_TAGS}]|${LONG_TAGS.join('|')})`;
/** An opening or closing supported tag, with any attributes. */
const TAG_PATTERN = new RegExp(String.raw`</?${TAG_NAME}(?:\s[^<>]*)?>`, 'gi');
/** A supported named entity other than `&amp;`, or a decimal or hex numeric entity. */
const ENTITY_PATTERN = /&(lt|gt|quot|#\d{1,7}|#[Xx][\dA-Fa-f]{1,6});/g;
const HEX_PREFIX = /^#x/i;
const NAMED_ENTITIES = new Map([['lt', '<'], ['gt', '>'], ['quot', '"']]);
/** Telegram keeps a numeric entity for this code point or above as written. */
const CODE_POINT_LIMIT = 0x10_FF_FF;
const FIRST_SURROGATE = 0xD8_00;
const LAST_SURROGATE = 0xDF_FF;

/**
 * Tells whether Telegram shows a numeric entity's code point as a character.
 * @param codePoint - The entity's code point.
 * @returns True from 1 up to below U+10FFFF, outside the surrogate range.
 */
function isShownCodePoint(codePoint: number): boolean {
  const isSurrogate = codePoint >= FIRST_SURROGATE && codePoint <= LAST_SURROGATE;
  return codePoint > 0 && codePoint < CODE_POINT_LIMIT && !isSurrogate;
}

/**
 * Decodes one entity as Telegram does, keeping as written a numeric entity
 * Telegram would not decode or could not show.
 * @param entity - The whole entity, e.g. `&#8362;`.
 * @param name - The entity's name or number, e.g. `#8362`.
 * @returns The decoded character, or `entity` when it has none.
 */
function decodeEntity(entity: string, name: string): string {
  const named = NAMED_ENTITIES.get(name);
  if (named !== undefined) return named;
  const isHex = HEX_PREFIX.test(name);
  const digits = name.slice(isHex ? 2 : 1);
  const codePoint = Number.parseInt(digits, isHex ? 16 : 10);
  return isShownCodePoint(codePoint) ? String.fromCodePoint(codePoint) : entity;
}

/**
 * Turns Telegram HTML into the plain text Telegram would have shown.
 *
 * Drops supported tags, keeps any other `<…>` as literal text, and decodes
 * supported entities — `&amp;` last, so `&amp;lt;` reads `&lt;`.
 * @param html - Message text in Telegram HTML.
 * @returns The message as plain text.
 */
export default function telegramHtmlToText(html: string): string {
  return html
    .replaceAll(TAG_PATTERN, '')
    .replaceAll(ENTITY_PATTERN, decodeEntity)
    .replaceAll('&amp;', '&');
}
