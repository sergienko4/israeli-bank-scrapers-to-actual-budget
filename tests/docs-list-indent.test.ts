/**
 * Keeps every list in docs/ the same on the docs site as on GitHub.
 *
 * GitHub reads Markdown as CommonMark, where a block belongs to a list item
 * when it is indented to the item's text: two columns in after `-`, three
 * after `1.`. MkDocs builds the docs site with Python-Markdown, which reads a
 * block's list level from its indent instead: four spaces for each level,
 * rounded down, and one level more for indented code. So a nested list, or a
 * paragraph, code block or table under a list item, that is indented by two
 * or three spaces sits inside the item on GitHub but beside it, or after the
 * list, on the docs site. This test parses every page with markdownlint's
 * Markdown parser and fails on a block under a list item that the two put at
 * different levels. Indent such a block four spaces for each list it is in.
 *
 * Lists in MkDocs admonition and tab bodies are not checked: GitHub shows
 * those bodies as code, or as text of the line above, never as lists, so
 * there is no GitHub layout to keep.
 */

import type { MicromarkToken } from 'markdownlint-cli2/markdownlint';
import { describe, expect, it } from 'vitest';

import { allOf, docsPages, parse, readRepoFile } from './helpers/docsMarkdown.js';

const LEVEL = 4;
const LISTS = new Set(['listOrdered', 'listUnordered']);
const NOT_BLOCKS = new Set([...LISTS, 'blockQuotePrefix', 'lineEnding', 'lineEndingBlank', 'linePrefix', 'listItemIndent']);
const LEADING_BLANKS = /^[ \t]*/;

/** A block under a list item, and the facts that set its level. */
interface IBlock {
  readonly line: number;
  readonly indent: number;
  readonly depth: number;
  readonly code: boolean;
}

/**
 * Finds the marker of the list item a token is in. A list's own markers are
 * in the item that holds the list.
 * @param token - A token.
 * @returns The marker, or undefined when the token is not a block of an item.
 */
function itemOf(token: MicromarkToken): MicromarkToken | undefined {
  const list = token.parent;
  if (list === null || !LISTS.has(list.type)) return undefined;
  if (token.type === 'listItemPrefix') return itemOf(list);
  const before = list.children.slice(0, list.children.indexOf(token));
  return before.findLast((child) => child.type === 'listItemPrefix');
}

/**
 * Counts the list items a token is in. A block quote starts the count over,
 * because GitHub and MkDocs both read a quote's text on its own.
 * @param token - A token.
 * @returns The number of items.
 */
function depthOf(token: MicromarkToken): number {
  const item = itemOf(token);
  return item === undefined ? 0 : 1 + depthOf(item);
}

/**
 * Tells whether a token is a block of a list item that starts below the
 * item's first line, so that its indent places it.
 * @param token - A token.
 * @returns True for such a block.
 */
function startsBelowItsItem(token: MicromarkToken): boolean {
  const item = itemOf(token);
  return !NOT_BLOCKS.has(token.type) && item !== undefined && item.startLine !== token.startLine;
}

/**
 * Measures the blank space before a token on its line, after any block-quote
 * marker before it, counting a tab up to the next multiple of four.
 * @param token - A token that starts the text of its line.
 * @param lines - The lines of the page.
 * @param quoteMarkers - The block-quote markers of the page.
 * @returns The indent, in columns.
 */
function indentOf(token: MicromarkToken, lines: readonly string[], quoteMarkers: readonly MicromarkToken[]): number {
  const before = quoteMarkers.filter((mark) => mark.startLine === token.startLine && mark.endColumn <= token.startColumn);
  const text = lines[token.startLine - 1].slice(Math.max(1, ...before.map((mark) => mark.endColumn)) - 1);
  const blanks = [...(LEADING_BLANKS.exec(text)?.[0] ?? '')];
  return blanks.reduce((width, blank) => (blank === '\t' ? width + LEVEL - (width % LEVEL) : width + 1), 0);
}

/**
 * Lists the blocks of list items that start below their item's first line.
 * @param markdown - Markdown source.
 * @returns The blocks, in document order.
 */
async function blocksUnderItems(markdown: string): Promise<IBlock[]> {
  const tokens = allOf(await parse(markdown));
  const lines = markdown.split('\n');
  const quoteMarkers = tokens.filter((token) => token.type === 'blockQuotePrefix');
  return tokens.filter(startsBelowItsItem).map((token) => ({
    line: token.startLine,
    indent: indentOf(token, lines, quoteMarkers),
    depth: depthOf(token),
    code: token.type === 'codeIndented',
  }));
}

/**
 * Tells whether the docs site puts a block at the list level GitHub does.
 * @param block - A block under a list item.
 * @returns True when the two agree.
 */
function sameLevel(block: IBlock): boolean {
  const level = Math.floor(block.indent / LEVEL);
  return block.code ? level > block.depth : level === block.depth;
}

/**
 * Describes a block for a failure message.
 * @param block - A block under a list item.
 * @returns `line N: indent I at list level D`.
 */
const describeBlock = (block: IBlock): string =>
  `line ${String(block.line)}: indent ${String(block.indent)} at list level ${String(block.depth)}`;

/**
 * Lists the blocks the docs site puts at another list level than GitHub.
 * @param markdown - Markdown source.
 * @returns One description per block.
 */
async function misplacedIn(markdown: string): Promise<string[]> {
  return (await blocksUnderItems(markdown)).filter((block) => !sameLevel(block)).map(describeBlock);
}

const PAGE_BLOCKS = await Promise.all(
  docsPages().map(async (page) => ({ page, blocks: await blocksUnderItems(readRepoFile(page)) })),
);

describe('the list-level check', () => {
  it.each([
    ['a nested list indented two spaces', '- Item\n  - Nested', ['line 2: indent 2 at list level 1']],
    ['a later nested item indented less than the first', '- Item\n    - First\n  - Second', ['line 3: indent 2 at list level 1']],
    ['a paragraph indented to the text of a numbered item', '1. Step\n\n   More.', ['line 3: indent 3 at list level 1']],
    ['a fenced block right under a numbered item', '1. Step\n   ```sh\n   run\n   ```', ['line 2: indent 3 at list level 1']],
    ['a nested list in a block quote', '> - Item\n>   - Nested', ['line 2: indent 2 at list level 1']],
    ['indented code six spaces in, which the docs site reads as text', '- Item\n\n      code', ['line 3: indent 6 at list level 1']],
  ])('flags %s', async (_form, markdown, misplaced) => {
    expect(await misplacedIn(markdown)).toEqual(misplaced);
  });

  it.each([
    ['four spaces for each level', '- Item\n    - Nested\n\n        More.\n\n    Back.'],
    ['a paragraph that goes on over lines', '- Item\n  goes on.'],
    ['a fenced block under a numbered item', '1. Step\n\n    ```sh\n    run\n    ```'],
    ['indented code eight spaces in', '- Item\n\n        code'],
    ['a nested list in a block quote', '> - Item\n>     - Nested'],
  ])('accepts %s', async (_form, markdown) => {
    expect(await misplacedIn(markdown)).toEqual([]);
  });
});

describe('lists in docs/**/*.md', () => {
  it('have blocks under list items, so the check below has input', () => {
    expect(PAGE_BLOCKS.some(({ blocks }) => blocks.length > 0)).toBe(true);
  });

  it('sit at the same level on the docs site as on GitHub', () => {
    const misplaced = PAGE_BLOCKS.flatMap(({ page, blocks }) =>
      blocks.filter((block) => !sameLevel(block)).map((block) => `${page} ${describeBlock(block)}`),
    );
    expect(misplaced).toEqual([]);
  });
});
