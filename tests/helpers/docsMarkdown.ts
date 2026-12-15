/**
 * Reads the documentation pages and parses them with markdownlint's Markdown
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
 * Lists the pages users take guidance from: the root Markdown files except the
 * changelog, which records history, and every page under docs/.
 * @returns Repository-relative POSIX paths, sorted within each group.
 */
export function guidancePages(): string[] {
  const root = readdirSync(ROOT, { encoding: 'utf8' }).filter((name) => name.endsWith('.md') && name !== 'CHANGELOG.md');
  return [...root.sort((a, b) => a.localeCompare(b)), ...docsPages()];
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

/**
 * Tells whether a token is a `[//]: # (text)` line, the Markdown comment that
 * hides release-please's version-block markers: CommonMark renders it as
 * nothing.
 * @param token - A token.
 * @returns True for a comment line.
 */
export const isCommentLine = (token: MicromarkToken): boolean =>
  token.type === 'definition' &&
  token.children.some((child) => child.type === 'definitionLabel' && child.text === '[//]') &&
  token.children.some((child) => child.type === 'definitionDestination' && child.text === '#');
