/**
 * WebhookDisplay — what Slack and Discord show for a webhook payload, so
 * tests can check untrusted text is shown as written and never read as markup.
 */

/** A raw `<` or `>`, or an `&` that does not start one of Slack's three entities. */
export const SLACK_LIVE = /[<>]|&(?!(?:amp|lt|gt);)/;
/** Discord markdown, mention, and masked-link characters. */
export const DISCORD_MARKUP = /[\\*_~`|<>[\]()]/;
/** Discord shows a backslash before anything but a letter, digit, or space as that character. */
const DISCORD_ESCAPE = /\\([^\da-z\s])/gi;
const SLACK_ENTITIES = new Map([['amp', '&'], ['lt', '<'], ['gt', '>']]);

/**
 * Renders Slack text the way Slack shows it.
 * @param text - Slack `text` with entities.
 * @returns The shown text.
 */
export function slackShows(text: string): string {
  return text.replaceAll(/&(amp|lt|gt);/g, (entity, name: string) => SLACK_ENTITIES.get(name) ?? entity);
}

/**
 * Renders Discord content the way Discord shows it.
 * @param content - Discord `content` with backslash escapes.
 * @returns The shown text.
 */
export function discordShows(content: string): string {
  return content.replaceAll(DISCORD_ESCAPE, '$1');
}

/**
 * Drops escaped characters, leaving only what Discord would read as markup.
 * @param content - Discord `content` with backslash escapes.
 * @returns The unescaped remainder.
 */
export function discordLive(content: string): string {
  return content.replaceAll(DISCORD_ESCAPE, '');
}
