/**
 * How a refused bank setting is shown after "Got:" in a validation message.
 */

/**
 * Shows a refused value without echoing text from the config: a number as
 * it is, null as `null`, anything else by its type only.
 * @param value - The refused value.
 * @returns The text shown after "Got:".
 */
export default function shownValue(value: unknown): string {
  const isShownAsIs = value === null || typeof value === 'number';
  return isShownAsIs ? String(value) : typeof value;
}
