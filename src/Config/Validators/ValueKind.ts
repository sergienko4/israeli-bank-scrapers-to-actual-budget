/**
 * Type rules for values read from external JSON: whether a value is an
 * object whose keys can be read, and what kind of value a refused setting
 * holds. Refusals name a value by its kind only, so no text from the config
 * is echoed.
 */

/**
 * Tells whether a value is an object whose keys can be read.
 * @param value - Any value read from the config.
 * @returns True for an object that is neither null nor a list.
 */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Names the kind of a value for a refusal message.
 * @param value - Any value read from the config.
 * @returns "missing", "null", "array", or the value's `typeof`.
 */
export function valueKind(value: unknown): string {
  if (value === undefined) return 'missing';
  if (Array.isArray(value)) return 'array';
  return value === null ? 'null' : typeof value;
}
