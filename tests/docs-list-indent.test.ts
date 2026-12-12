/**
 * Keeps every list in docs/ the same shape on the docs site as on GitHub:
 * the same items, at the same levels, holding the same blocks.
 *
 * GitHub reads Markdown as CommonMark. MkDocs builds the docs site with
 * Python-Markdown, which reads lists in two other ways. It takes a block's
 * list level from its indent: four spaces for each level, rounded down, and
 * one level more for indented code, where GitHub lines the block up with the
 * item's text, two columns in after `-` and three after `1.`. And it splits
 * a page into chunks at blank lines, and at headings, rules and HTML blocks
 * outside lists, then reads each chunk from its first block. So a list item
 * in a chunk that starts with anything but an item of its own list, or of a
 * list that holds it, leaves its list there: it becomes text of the block
 * above it, or an item nested in the item above. A quote, table or paragraph
 * right under another block in a list item can become text of that block
 * too.
 *
 * This test parses every page with markdownlint's Markdown parser and fails
 * on a nested list item, or another block under a list item that starts a
 * chunk, that is not indented four spaces for each list it is in, and at
 * least four more for indented code (`indent I at list level D`). It also
 * fails on a list item in a chunk that starts with anything but an item of
 * its own list or of a list that holds it, and on a block under a list item,
 * other than a list item or fenced code block, with no blank line above it
 * (`needs a blank line above`).
 *
 * Not checked, though the docs site can read them otherwise:
 * - the lines after a block's first line;
 * - markers wider than four columns, such as `100.`;
 * - a nested item six or seven spaces in right under its item's text, which
 *   GitHub reads as text;
 * - tabs after a block-quote marker;
 * - a list item right under an empty `>` line that ends a quote, which the
 *   test takes for a blank line;
 * - a fenced code block right under a table, quote or nested list in a list
 *   item;
 * - a block right under a list, with no blank line between them;
 * - spacing, such as whether an item's text is a paragraph, or the spaces
 *   GitHub keeps at the start of indented code in a list item.
 *
 * Lists in MkDocs admonition and tab bodies are not checked either: GitHub
 * shows those bodies as code, or as text of the line above, never as lists.
 * Some blank lines the test asks for are not needed, such as above a block
 * quote indented less than four spaces right under its item's text.
 */

import type { MicromarkToken } from 'markdownlint-cli2/markdownlint';
import { describe, expect, it } from 'vitest';

import { allOf, docsPages, parse, readRepoFile } from './helpers/docsMarkdown.js';

const LEVEL = 4;
const LISTS = new Set(['listOrdered', 'listUnordered']);
const CONTAINERS = new Set([...LISTS, 'blockQuote']);
const LAYOUT = new Set(['blockQuotePrefix', 'lineEnding', 'lineEndingBlank', 'linePrefix', 'listItemIndent']);
const NOT_BLOCKS = new Set([...LISTS, ...LAYOUT]);
const CHUNK_ENDS = new Set(['atxHeading', 'htmlFlow', 'setextHeading', 'thematicBreak']);
const NO_BLANK_NEEDED = new Set(['codeFenced', 'listItemPrefix']);
const BLANK_LINE = /^[\s>]*$/;
const LEADING_BLANKS = /^[ \t]*/;

/** A parsed page, with the chunks the docs site splits it into. */
interface IPage {
  readonly tokens: readonly MicromarkToken[];
  readonly lines: readonly string[];
  /** The line each line's chunk starts on, by line number. */
  readonly chunkStart: readonly number[];
}

/** A block under a list item, and the facts that set its level. */
interface IBlock {
  readonly line: number;
  readonly indent: number;
  readonly depth: number;
  readonly type: string;
  readonly startsChunk: boolean;
}

/** Something the docs site reads otherwise than GitHub, and its line. */
interface IProblem {
  readonly line: number;
  readonly text: string;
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
 * Lists the lines inside fenced code blocks, which the docs site sets aside
 * before it splits a page into chunks.
 * @param tokens - Every token of a page.
 * @returns The line numbers.
 */
function fencedLines(tokens: readonly MicromarkToken[]): Set<number> {
  const inside = (fence: MicromarkToken): number[] =>
    Array.from({ length: Math.max(0, fence.endLine - fence.startLine - 1) }, (_, offset) => fence.startLine + 1 + offset);
  return new Set(tokens.filter((token) => token.type === 'codeFenced').flatMap(inside));
}

/**
 * Lists the lines a chunk ends on: blank lines outside fenced code, and the
 * last lines of headings, rules and HTML blocks outside lists.
 * @param tokens - Every token of a page.
 * @param lines - The lines of the page.
 * @returns The line numbers.
 */
function chunkEnds(tokens: readonly MicromarkToken[], lines: readonly string[]): Set<number> {
  const fenced = fencedLines(tokens);
  const blanks = lines.flatMap((text, index) => (BLANK_LINE.test(text) && !fenced.has(index + 1) ? [index + 1] : []));
  const breaks = tokens.filter((token) => CHUNK_ENDS.has(token.type) && !LISTS.has(token.parent?.type ?? ''));
  return new Set([...blanks, ...breaks.map((token) => token.endLine)]);
}

/**
 * Parses a page and finds the chunk each of its lines is in.
 * @param markdown - Markdown source.
 * @returns The page.
 */
async function readPage(markdown: string): Promise<IPage> {
  const tokens = allOf(await parse(markdown));
  const lines = markdown.split('\n');
  const ends = chunkEnds(tokens, lines);
  const chunkStart = [1];
  lines.forEach((_, index) => {
    chunkStart.push(ends.has(index) ? index + 1 : chunkStart[index]);
  });
  return { tokens, lines, chunkStart };
}

/**
 * Lists the blocks of list items that start below their item's first line.
 * @param page - A parsed page.
 * @returns The blocks, in document order.
 */
function blocksUnderItems(page: IPage): IBlock[] {
  const quoteMarkers = page.tokens.filter((token) => token.type === 'blockQuotePrefix');
  return page.tokens.filter(startsBelowItsItem).map((token) => ({
    line: token.startLine,
    indent: indentOf(token, page.lines, quoteMarkers),
    depth: depthOf(token),
    type: token.type,
    startsChunk: page.chunkStart[token.startLine] === token.startLine,
  }));
}

/**
 * Tells whether the docs site puts a block at another list level than
 * GitHub. It takes the level from the indent of a list item, and of a block
 * that starts a chunk; it reads other blocks with the block above them.
 * @param block - A block under a list item.
 * @returns True when the two disagree.
 */
function misplaced(block: IBlock): boolean {
  if (block.type !== 'listItemPrefix' && !block.startsChunk) return false;
  const level = Math.floor(block.indent / LEVEL);
  return block.type === 'codeIndented' ? level <= block.depth : level !== block.depth;
}

/**
 * Tells whether a block under a list item needs a blank line above it, as
 * the docs site reads it as more of the block above unless it starts a
 * chunk, or is a list item or fenced code block.
 * @param block - A block under a list item.
 * @returns True when the blank line is missing.
 */
const unseparated = (block: IBlock): boolean => !block.startsChunk && !NO_BLANK_NEEDED.has(block.type);

/**
 * Lists the lists a token is in, from the nearest out. The walk stops at a
 * block quote, because the docs site reads a quote's text on its own.
 * @param token - A token, or null.
 * @returns The lists.
 */
const listsOf = (token: MicromarkToken | null): MicromarkToken[] =>
  token !== null && LISTS.has(token.type) ? [token, ...listsOf(token.parent)] : [];

/**
 * Finds the first block on each line: the block the docs site reads a
 * chunk from when the chunk starts on that line.
 * @param tokens - Every token of a page, in document order.
 * @returns The first block, by line number.
 */
function firstBlocks(tokens: readonly MicromarkToken[]): Map<number, MicromarkToken> {
  const inFlow = (token: MicromarkToken): boolean => token.parent === null || CONTAINERS.has(token.parent.type);
  const blocks = tokens.filter((token) => inFlow(token) && !CONTAINERS.has(token.type) && !LAYOUT.has(token.type));
  return new Map([...blocks].reverse().map((block) => [block.startLine, block]));
}

/**
 * Tells whether the docs site keeps a list item an item: it does when the
 * item starts its chunk, or the chunk starts with an item of the item's own
 * list or of a list it is in.
 * @param item - A list item marker.
 * @param page - The parsed page.
 * @param first - The first block on each line of the page.
 * @returns True when the item stays an item.
 */
function staysAnItem(item: MicromarkToken, page: IPage, first: ReadonlyMap<number, MicromarkToken>): boolean {
  const start = page.chunkStart[item.startLine];
  const head = first.get(start);
  const headList = head?.type === 'listItemPrefix' ? head.parent : null;
  return start === item.startLine || (headList !== null && listsOf(item.parent).includes(headList));
}

/**
 * Lists the lines of list items that the docs site takes into the block
 * their chunk starts with.
 * @param page - A parsed page.
 * @returns The line numbers.
 */
function swallowedItems(page: IPage): number[] {
  const first = firstBlocks(page.tokens);
  const items = page.tokens.filter((token) => token.type === 'listItemPrefix');
  return items.filter((item) => !staysAnItem(item, page, first)).map((item) => item.startLine);
}

/**
 * Describes a block at the wrong level.
 * @param block - A block under a list item.
 * @returns The problem, as `line N: indent I at list level D`.
 */
const wrongLevel = (block: IBlock): IProblem => ({
  line: block.line,
  text: `line ${String(block.line)}: indent ${String(block.indent)} at list level ${String(block.depth)}`,
});

/**
 * Describes a line that needs a blank line above it.
 * @param line - The line number.
 * @returns The problem, as `line N: needs a blank line above`.
 */
const needsBlankLine = (line: number): IProblem => ({ line, text: `line ${String(line)}: needs a blank line above` });

/**
 * Lists what the docs site reads otherwise than GitHub on a page.
 * @param page - A parsed page.
 * @returns One description per problem, by line.
 */
function problemsOf(page: IPage): string[] {
  const blocks = blocksUnderItems(page);
  const problems = [
    ...blocks.filter(misplaced).map(wrongLevel),
    ...blocks.filter(unseparated).map((block) => needsBlankLine(block.line)),
    ...swallowedItems(page).map((line) => needsBlankLine(line)),
  ];
  return problems.sort((a, b) => a.line - b.line).map((problem) => problem.text);
}

/**
 * Lists what the docs site reads otherwise than GitHub in Markdown source.
 * @param markdown - Markdown source.
 * @returns One description per problem, by line.
 */
const problemsIn = async (markdown: string): Promise<string[]> => problemsOf(await readPage(markdown));

const PAGES = await Promise.all(
  docsPages().map(async (path) => {
    const page = await readPage(readRepoFile(path));
    return { path, blocks: blocksUnderItems(page).length, problems: problemsOf(page) };
  }),
);

describe('the docs list check', () => {
  it.each([
    ['a nested list indented two spaces', '- Item\n  - Nested', ['line 2: indent 2 at list level 1']],
    ['a later nested item indented less than the first', '- Item\n    - First\n  - Second', ['line 3: indent 2 at list level 1']],
    ['a paragraph indented to the text of a numbered item', '1. Step\n\n   More.', ['line 3: indent 3 at list level 1']],
    ['a fenced block indented to the text of a numbered item', '1. Step\n\n   ```sh\n   run\n   ```', ['line 3: indent 3 at list level 1']],
    ['a nested list in a block quote', '> - Item\n>   - Nested', ['line 2: indent 2 at list level 1']],
    ['indented code six spaces in, which the docs site reads as text', '- Item\n\n      code', ['line 3: indent 6 at list level 1']],
    ['a block quote right under the text of an item', '- Item\n    > Quote', ['line 2: needs a blank line above']],
    ['a paragraph right under a fenced block', '- Item\n\n    ```sh\n    run\n    ```\n    More.', ['line 6: needs a blank line above']],
    ['an item right under a paragraph of the item above', '- Item 1\n\n    More.\n- Item 2', ['line 4: needs a blank line above']],
    ['an item right under a list nested in the item above', '- Outer\n\n    - Inner\n- Outer 2', ['line 4: needs a blank line above']],
    ['an item right under a fenced block', '- Item 1\n\n    ```sh\n    run\n    ```\n- Item 2', ['line 6: needs a blank line above']],
    ['an item right under a heading in the item above', '- Item 1\n\n    ## Heading\n- Item 2', ['line 4: needs a blank line above']],
    ['a list right under a paragraph', 'Intro:\n- Item', ['line 2: needs a blank line above']],
  ])('flags %s', async (_form, markdown, problems) => {
    expect(await problemsIn(markdown)).toEqual(problems);
  });

  it.each([
    ['four spaces for each level', '- Item\n    - Nested\n\n        More.\n\n    Back.'],
    ['a paragraph that goes on over lines', '- Item\n  goes on.'],
    ['a fenced block under a numbered item', '1. Step\n\n    ```sh\n    run\n    ```'],
    ['a fenced block right under the text of a numbered item', '1. Step\n   ```sh\n   run\n   ```'],
    ['indented code eight spaces in', '- Item\n\n        code'],
    ['a nested list in a block quote', '> - Item\n>     - Nested'],
    ['an item after a blank line', '- Item 1\n\n    More.\n\n- Item 2'],
    ['an item right under a list nested in the item above', '- Item 1\n    - Nested\n- Item 2'],
    ['a list right under a heading', '## Heading\n- Item'],
  ])('accepts %s', async (_form, markdown) => {
    expect(await problemsIn(markdown)).toEqual([]);
  });
});

describe('lists in docs/**/*.md', () => {
  it('have blocks under list items, so the check below has input', () => {
    expect(PAGES.some(({ blocks }) => blocks > 0)).toBe(true);
  });

  it('read the same on the docs site as on GitHub', () => {
    const problems = PAGES.flatMap(({ path, problems: found }) => found.map((problem) => `${path} ${problem}`));
    expect(problems).toEqual([]);
  });
});
