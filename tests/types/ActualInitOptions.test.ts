/**
 * Every Actual API connection in src/ turns the API's console logging off.
 *
 * `@actual-app/api` logs at info level unless its init call receives
 * `verbose: false`, and its reconcile step then prints each imported
 * transaction to stdout, which is the container's log. One connection that
 * skips quietInitOptions brings those lines back, so this scans the source
 * for every init call rather than trusting each caller's own test.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..', '..', 'src');
const INIT_CALL = /\.init\(/g;
const QUIET_CALL = /^\s*quietInitOptions\(/;
const VARIABLE_ARGUMENT = /^\s*([A-Za-z_]\w*)\s*\)/;

/** One init call found in the source. */
interface IInitCall {
  readonly location: string;
  readonly quiet: boolean;
}

/**
 * Lists the TypeScript and JavaScript files under src/.
 * @returns Paths relative to src/.
 */
function sourceFiles(): string[] {
  return readdirSync(SRC, { encoding: 'utf8', recursive: true }).filter((path) =>
    /\.(ts|js)$/.test(path),
  );
}

/**
 * Reports whether an init call's options come from quietInitOptions.
 * @param before - The source text up to the call's `.init(`.
 * @param argument - The source text after the call's opening parenthesis.
 * @returns True for a quietInitOptions call, or a constant that the statement
 *   just before the call builds with quietInitOptions.
 */
function isQuiet(before: string, argument: string): boolean {
  if (QUIET_CALL.test(argument)) return true;
  const variable = VARIABLE_ARGUMENT.exec(argument)?.[1];
  if (variable === undefined) return false;
  const builtJustBefore = new RegExp(
    `\\bconst\\s+${variable}\\s*(?::[^=;]*)?=\\s*quietInitOptions\\([^;]*\\);\\s*(?:await\\s+)?[\\w.]*$`,
  );
  return builtJustBefore.test(before);
}

/**
 * Finds the init calls in one source file.
 * @param file - Path relative to src/.
 * @returns Each call's file and line, and whether its options come from quietInitOptions.
 */
function initCalls(file: string): IInitCall[] {
  const text = readFileSync(join(SRC, file), 'utf8');
  return [...text.matchAll(INIT_CALL)].map((match) => {
    const before = text.slice(0, match.index);
    return {
      location: `${file}:${String(before.split('\n').length)}`,
      quiet: isQuiet(before, text.slice(match.index + match[0].length)),
    };
  });
}

describe('Actual API connections', () => {
  it('builds the options of every init call with quietInitOptions', () => {
    const calls = sourceFiles().flatMap(initCalls);

    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((call) => !call.quiet).map((call) => call.location)).toEqual([]);
  });
});
