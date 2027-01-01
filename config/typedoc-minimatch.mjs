/**
 * Lets TypeDoc 0.28 run on minimatch 11.
 *
 * TypeDoc calls `matchOne` on every folder to decide whether to look inside.
 * minimatch 11 made that method private, so `npm run docs` would stop with a
 * TypeError. TypeDoc loads this plugin before it looks for source files, and
 * the plugin puts the method back on top of the public `match()`.
 *
 * minimatch is not listed in devDependencies on purpose. npm rejects an
 * override whose range differs from a direct dependency on the same package,
 * and a Dependabot update would change only one of the two.
 *
 * Remove this file, its `plugin` entry in config/typedoc.json and the
 * `minimatch` override once TypeDoc itself accepts minimatch 11.
 *
 * @see https://github.com/TypeStrong/typedoc/pull/3177
 */

import { Minimatch } from 'minimatch';

/**
 * Tells whether a folder can still lead to a file the pattern matches.
 *
 * TypeDoc asks once per brace alternative and joins the answers with "or".
 * `match()` covers every alternative itself, so the one TypeDoc passes as the
 * second argument is not needed.
 *
 * `match()` reverses its answer for a pattern that starts with `!`, which
 * `matchOne` never did. Comparing with `negate` undoes that.
 *
 * One answer differs from the old method. TypeDoc writes a folder at the top
 * of a drive with two slashes, for example `C://docs`. The old method rejected
 * that when the pattern names the folder, so TypeDoc skipped its files.
 * `match()` reads two slashes as one, so TypeDoc finds them.
 *
 * @this {Minimatch}
 * @param {string[]} pathParts The folder path, split at every slash.
 * @returns {boolean} True when TypeDoc has to look inside the folder.
 */
function matchOne(pathParts) {
  return this.match(pathParts.join('/'), true) !== this.negate;
}

/** Adds `matchOne` where it is missing. TypeDoc calls this on every plugin. */
export function load() {
  Minimatch.prototype.matchOne ??= matchOne;
}
