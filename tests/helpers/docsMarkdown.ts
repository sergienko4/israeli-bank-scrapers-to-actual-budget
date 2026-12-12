/**
 * Reads the pages under docs/ and parses them with markdownlint's Markdown
 * parser, for the tests that check those pages.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { MicromarkToken, Rule } from 'markdownlint-cli2/markdownlint';
import { lint } from 'markdownlint-cli2/markdownlint/promise';

/** The repository root. */
export const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/**
 * Reads a repository file as text.
 * @param relPath - Path relative to the repository root.
 * @returns File content.
 */
export const readRepoFile = (relPath: string): string => readFileSync(join(ROOT, relPath), 'utf8');

/**
 * Lists every Markdown page under docs/.
 * @returns Repository-relative POSIX paths, sorted.
 */
export function docsPages(): string[] {
  const entries = readdirSync(join(ROOT, 'docs'), { recursive: true, encoding: 'utf8' });
  const pages = entries.filter((entry) => entry.endsWith('.md'));
  return pages.map((entry) => `docs/${entry.split(sep).join('/')}`).sort((a, b) => a.localeCompare(b));
}

/**
 * Parses Markdown with markdownlint's micromark parser, which knows
 * CommonMark and GitHub's extensions, through markdownlint-cli2.
 * @param markdown - Markdown source.
 * @returns The top-level tokens.
 */
export async function parse(markdown: string): Promise<readonly MicromarkToken[]> {
  let tokens: readonly MicromarkToken[] = [];
  const capture: Rule = {
    names: ['capture-tokens'],
    description: 'Hands the parsed tokens to this test',
    tags: ['test'],
    parser: 'micromark',
    function: (params) => {
      tokens = params.parsers.micromark.tokens;
    },
  };
  const config = { default: false, 'capture-tokens': true };
  await lint({ strings: { page: markdown }, config, customRules: [capture] });
  return tokens;
}

/**
 * Lists tokens and every token under them, in document order.
 * @param tokens - Parsed tokens.
 * @returns The tokens, flattened.
 */
export const allOf = (tokens: readonly MicromarkToken[]): MicromarkToken[] =>
  tokens.flatMap((token) => [token, ...allOf(token.children)]);
