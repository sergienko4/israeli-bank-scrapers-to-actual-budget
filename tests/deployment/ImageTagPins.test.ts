/**
 * Image tags in the guidance and the shipped compose files. Each release
 * reaches GHCR and Docker Hub only as `vX.Y.Z`: there is no `latest` tag and
 * no floating `vX` or `vX.Y` tag. So every image they pull or run must name a
 * tag that exists, a concrete tag must be the current release, and
 * release-please must move every concrete tag to the next release in its
 * release pull request. The markers that tell it to must stay out of sight and
 * out of the commands users paste: zsh, the default macOS shell, hands a
 * trailing `# comment` typed at its prompt to the command as arguments.
 */
import { describe, expect, it } from 'vitest';

import { allOf, guidancePages, isCommentLine, parse, readRepoFile } from '../helpers/docsMarkdown.js';

/** One line of a repository file. */
interface IFileLine {
  readonly file: string;
  readonly text: string;
  readonly where: string;
  /** The language of the Markdown code fence holding the line: `''` when it names none, undefined outside a fence. */
  readonly fence: string | undefined;
}

/** One reference to the image, and whether users run it as written. */
interface IImageRef extends IFileLine {
  readonly tag: string | undefined;
  readonly runnable: boolean;
}

/** A line release-please's generic updater bumps. */
interface IBumpedLine extends IFileLine {
  /** True when the line's own marker bumps it, false when a version block holds it. */
  readonly inline: boolean;
}

/** A Markdown code fence that is open. */
interface IOpenFence {
  readonly delimiter: string;
  readonly language: string;
}

/** One `extra-files` entry of the release-please configuration. */
interface IExtraFile {
  readonly type?: string;
  readonly path?: string;
}

/** The compose files the repository ships. */
const COMPOSE_FILES = ['docker-compose.yml', 'docker-compose.vm.yml'];

/** Decision records keep the wording of their time, so they are not guidance. */
const DECISION_RECORDS = 'docs/decisions/';

/**
 * A reference to the image, with its tag when it has one. The name inside a
 * URL path, such as the Docker Hub page or a badge, is not a reference, and
 * neither is the mobile app's repository.
 */
const IMAGE_REF = /(?<![\w./-])(?:(?:ghcr|docker)\.io\/)?sergienko4\/israeli-bank-importer(?![\w-])(?::([\w.<>-]+))?/g;

/** Tags that stand for any release in an example. */
const PLACEHOLDER_TAGS = ['v1.x.x', 'vX.Y.Z', '<tag>'];

/** The tag a release rehearsal publishes to GHCR. */
const REHEARSAL_TAG = 'rehearsal';

/** A line that opens a Markdown code fence, also inside a block quote or a list: its delimiter and language. */
const OPENING_FENCE = /^[\s>]*(`{3,}|~{3,})\s*([^\s`]*)/;

/** A line that can close a Markdown code fence: a delimiter alone. */
const CLOSING_FENCE = /^[\s>]*(`{3,}|~{3,})\s*$/;

/** Code fence languages whose `#` starts a comment that no shell reads. */
const YAML_FENCES = new Set(['yaml', 'yml']);

/** `latest` named as a tag, unless the text says there is none. */
const LATEST_TAG = /(?<!\b[Nn]o )`latest`/;

/** The image, local or published, under a `latest` tag. */
const IMAGE_LATEST = /israeli-bank-importer:latest\b/;

/** Any release-please marker. */
const ANY_MARKER = /x-release-please-/;

/** Every release-please marker on a line, by its full name. */
const MARKER_NAME = /x-release-please-[\w-]+/g;

/**
 * The markers of the `version` scope, the only one that writes the whole
 * version: the others write one number, or a date, over the first number they
 * find on the line, such as the `4` in `sergienko4`.
 */
const VERSION_MARKERS = new Set(['x-release-please-version', 'x-release-please-start-version', 'x-release-please-end']);

/** A compose pull that names no service, so it pulls every one. */
const PULL_EVERY_SERVICE = /docker compose pull(?![ \t]+[\w-])/;

/** The step that moves a pinned image to the next release. */
const MOVE_TAG = /new release's tag/;

/** A marker that bumps its own line, as release-please's generic updater matches it. */
const INLINE_MARKER = /x-release-please-(?:major|minor|patch|version-date|version|date)/;

/** The marker that opens a block of lines release-please bumps. */
const BLOCK_START = /x-release-please-start-(?:major|minor|patch|version-date|version|date)/;

/** The marker that closes a block, itself the block's last bumped line. */
const BLOCK_END = /x-release-please-end/;

/**
 * A version block's marker as a Markdown comment line of its own, also inside
 * a block quote or a list. CommonMark renders such a link definition as
 * nothing, so it needs no renderer that hides HTML comments, Docker Hub's
 * included.
 */
const HIDDEN_MARKER = /^[\s>]*\[\/\/\]: # \(x-release-please-(?:start-version|end)\)$/;

/** The inline marker as a comment ending a YAML line. */
const YAML_MARKER = /\s# x-release-please-version$/;

/** The version release-please's generic updater replaces: the first one on a bumped line. */
const SEMVER = /(\d+)\.(\d+)\.(\d+)(-[\w.]+)?(\+[-\w.]+)?/;

/** A version no release reaches, standing in for the next release. */
const NEXT_VERSION = '99.98.97';

/**
 * Reads the current release's version from the release-please manifest.
 * @returns The version, such as `1.46.1`.
 */
function releaseVersion(): string {
  const manifest = JSON.parse(readRepoFile('config/release-please/manifest.json')) as Record<string, string>;
  return manifest['.'];
}

/**
 * Reads the files release-please bumps the version in.
 * @returns The `extra-files` entries of the root package.
 */
function extraFiles(): IExtraFile[] {
  const config = JSON.parse(readRepoFile('config/release-please/config.json')) as {
    packages: Record<string, { 'extra-files'?: IExtraFile[] }>;
  };
  return config.packages['.']['extra-files'] ?? [];
}

/**
 * Lists every file that may pull or run the image.
 * @returns The guidance pages and the compose files.
 */
function scannedFiles(): string[] {
  return [...guidancePages(), ...COMPOSE_FILES];
}

/**
 * Splits a repository file into lines labelled by their place and, in
 * Markdown, by the code fence holding them.
 * @param file - Path relative to the repository root.
 * @returns One entry per line.
 */
const fileLines = (file: string): IFileLine[] => linesOf(file, readRepoFile(file));

/**
 * Splits text, with either line ending, into lines labelled by their place
 * and, in Markdown, by the code fence holding them.
 * @param file - The file the text is in; its extension tells Markdown apart.
 * @param content - The text.
 * @returns One entry per line.
 */
function linesOf(file: string, content: string): IFileLine[] {
  const markdown = file.endsWith('.md');
  let open: IOpenFence | undefined;
  return content.split(/\r?\n/).map((text, index) => {
    const opening = markdown && open === undefined ? OPENING_FENCE.exec(text) : null;
    if (opening !== null) open = { delimiter: opening[1], language: opening[2] };
    const fence = open?.language;
    if (opening === null && open !== undefined && closesFence(open, text)) open = undefined;
    return { file, text, fence, where: `${file}:${String(index + 1)}: ${text.trim()}` };
  });
}

/**
 * Tells whether a line closes an open code fence: a delimiter of the same
 * character, at least as long as the one that opened it.
 * @param open - The open fence.
 * @param text - The line.
 * @returns True when the line closes the fence.
 */
function closesFence(open: IOpenFence, text: string): boolean {
  const delimiter = CLOSING_FENCE.exec(text)?.[1] ?? '';
  return delimiter.startsWith(open.delimiter[0]) && delimiter.length >= open.delimiter.length;
}

/**
 * Lists the image references in a file. Markdown runs only what is in a code
 * fence. A compose file runs every line, comments included, since a commented
 * service is there to be uncommented.
 * @param file - Path relative to the repository root.
 * @returns One entry per reference.
 */
function imageRefs(file: string): IImageRef[] {
  const compose = COMPOSE_FILES.includes(file);
  return fileLines(file).flatMap((line) => {
    const runnable = compose || line.fence !== undefined;
    return [...line.text.matchAll(IMAGE_REF)].map((match) => ({ ...line, tag: match[1], runnable }));
  });
}

/**
 * Lists the image references in every scanned file.
 * @returns One entry per reference.
 */
function allImageRefs(): IImageRef[] {
  return scannedFiles().flatMap(imageRefs);
}

/**
 * Picks the lines release-please's generic updater bumps, the way its
 * `updateContent` walks a file: a line with an inline marker, and every line
 * after a block's start marker up to and including its end marker.
 * @param lines - The lines of one file.
 * @returns The bumped lines.
 */
function bumpedLines(lines: readonly IFileLine[]): IBumpedLine[] {
  let inBlock = false;
  return lines.flatMap((line): IBumpedLine[] => {
    if (INLINE_MARKER.test(line.text)) return [{ ...line, inline: true }];
    if (!inBlock) {
      inBlock = BLOCK_START.test(line.text);
      return [];
    }
    inBlock = !BLOCK_END.test(line.text);
    return [{ ...line, inline: false }];
  });
}

/**
 * Lists the lines of the scanned files that release-please bumps.
 * @returns One entry per bumped line.
 */
function allBumpedLines(): IBumpedLine[] {
  return scannedFiles().flatMap((file) => bumpedLines(fileLines(file)));
}

/**
 * Spells a file's version block markers in order: `S` for a start, `E` for an
 * end, and `B` for a line with both, which opens a block it does not close.
 * @param file - Path relative to the repository root.
 * @returns The markers, such as `SESE`.
 */
function blockMarkers(file: string): string {
  return fileLines(file).map(({ text }) => {
    const marker = (BLOCK_START.test(text) ? 'S' : '') + (BLOCK_END.test(text) ? 'E' : '');
    return marker === 'SE' ? 'B' : marker;
  }).join('');
}

/**
 * Tells whether a Markdown line keeps its marker out of sight and out of the
 * commands users paste. Outside a code fence the marker must be a version
 * block's comment line that the parser reads as one: a link definition cannot
 * interrupt a paragraph, and one indented into an indented code block, as in
 * a content tab, shows as code. Inside a fence only a YAML line may carry it,
 * as the comment that ends the line: a shell line would hand it to the command.
 * @param line - A Markdown line holding a marker.
 * @param commentLine - True when the parser reads the line as a `[//]: #` comment line.
 * @returns True when the marker is hidden.
 */
function hidesMarker(line: Pick<IFileLine, 'text' | 'fence'>, commentLine: boolean): boolean {
  if (line.fence !== undefined) return YAML_FENCES.has(line.fence) && YAML_MARKER.test(line.text);
  return commentLine && HIDDEN_MARKER.test(line.text);
}

/**
 * Lists the lines markdownlint's CommonMark parser, which renders as GitHub
 * does, reads as `[//]: #` comment lines.
 * @param markdown - Markdown source.
 * @returns The 1-based line numbers.
 */
async function commentLines(markdown: string): Promise<Set<number>> {
  const tokens = allOf(await parse(markdown));
  return new Set(tokens.filter(isCommentLine).map((token) => token.startLine));
}

/**
 * Lists the lines of a Markdown file that show a marker to readers or hand it
 * to a shell.
 * @param file - Path relative to the repository root.
 * @param content - The file's text.
 * @returns The lines that expose a marker.
 */
async function exposedMarkers(file: string, content: string): Promise<IFileLine[]> {
  if (!ANY_MARKER.test(content)) return [];
  const comments = await commentLines(content);
  return linesOf(file, content).filter(
    (line, index) => ANY_MARKER.test(line.text) && !hidesMarker(line, comments.has(index + 1)),
  );
}

/**
 * Tells whether release-please's bump of a line moves the current release and
 * nothing else: the first version on the line is the release, and no copy of
 * it is left behind.
 * @param text - The bumped line.
 * @param version - The current release's version.
 * @returns True when the bump moves exactly the pinned release.
 */
function bumpsOnlyTheRelease(text: string, version: string): boolean {
  const bumped = text.replace(SEMVER, NEXT_VERSION);
  return SEMVER.exec(text)?.[0] === version && !bumped.includes(version);
}

describe('image tags in the guidance and compose files', () => {
  it('names a tag on every image they pull or run', () => {
    const untagged = allImageRefs().filter((ref) => ref.runnable && ref.tag === undefined);
    expect(untagged.map((ref) => ref.where)).toEqual([]);
  });

  it('names only tags the registries publish: the current release, or a placeholder', () => {
    const published = [`v${releaseVersion()}`, ...PLACEHOLDER_TAGS, REHEARSAL_TAG];
    const unpublished = allImageRefs().filter((ref) => ref.tag !== undefined && !published.includes(ref.tag));
    expect(unpublished.map((ref) => ref.where)).toEqual([]);
  });

  it('never names latest as a tag', () => {
    const files = scannedFiles().filter((file) => !file.startsWith(DECISION_RECORDS));
    const claims = files.flatMap(fileLines).filter(({ text }) => LATEST_TAG.test(text) || IMAGE_LATEST.test(text));
    expect(claims.map(({ where }) => where)).toEqual([]);
  });

  it("moves the portal's tag with the importer's wherever a pull updates every service", () => {
    const pulling = scannedFiles().filter((file) => fileLines(file).some(({ text }) => PULL_EVERY_SERVICE.test(text)));
    const unmoved = pulling.filter((file) => {
      const steps = fileLines(file).filter(({ text }) => MOVE_TAG.test(text));
      return steps.length === 0 || steps.some(({ text }) => !text.includes('portal'));
    });
    expect(unmoved).toEqual([]);
  });
});

describe('release-please moves the pinned tags', () => {
  it('bumps every line that pins the current release', () => {
    const pinned = `v${releaseVersion()}`;
    const bumped = new Set(allBumpedLines().map(({ where }) => where));
    const missed = allImageRefs().filter((ref) => ref.tag === pinned && !bumped.has(ref.where));
    expect(missed.map((ref) => ref.where)).toEqual([]);
  });

  it('moves the current release, and nothing else, on every line it bumps', () => {
    const version = releaseVersion();
    const changed = allBumpedLines().filter((line) => line.inline || SEMVER.test(line.text));
    const wrong = changed.filter(({ text }) => !bumpsOnlyTheRelease(text, version));
    expect(wrong.map(({ where }) => where)).toEqual([]);
  });

  it.each([
    ['moves the pin', 'image: sergienko4/israeli-bank-importer:v1.2.3  # x', true],
    ['leaves a second copy behind', 'docker pull ghcr.io/x:v1.2.3 && docker pull x:v1.2.3  # x', false],
    ['bumps an address first', 'PORTAL_HOST=0.0.0.0 image: x:v1.2.3  # x', false],
  ])('tells a bump that %s', (_case, text, expected) => {
    expect(bumpsOnlyTheRelease(text, '1.2.3')).toBe(expected);
  });

  it('bumps a marked line, and a block from after its start through its end', () => {
    const texts = [
      'a',
      'b # x-release-please-version',
      'c [//]: # (x-release-please-start-version)',
      'd',
      'e [//]: # (x-release-please-end)',
      'f',
    ];
    const lines = texts.map((text) => ({ file: 'example.md', text, where: text, fence: undefined }));
    expect(bumpedLines(lines).map(({ text }) => text[0])).toEqual(['b', 'd', 'e']);
  });

  it('marks lines only with the version scope, the one that writes the whole version', () => {
    const lines = scannedFiles().flatMap((file) => fileLines(file));
    const other = lines.filter(({ text }) => [...text.matchAll(MARKER_NAME)].some(([name]) => !VERSION_MARKERS.has(name)));
    expect(other.map(({ where }) => where)).toEqual([]);
  });

  it('marks a compose file line only with the YAML comment that ends it', () => {
    const lines = COMPOSE_FILES.flatMap((file) => fileLines(file));
    const misplaced = lines.filter(({ text }) => ANY_MARKER.test(text) && !YAML_MARKER.test(text));
    expect(misplaced.map(({ where }) => where)).toEqual([]);
  });

  it('closes every version block it opens', () => {
    const unclosed = scannedFiles().filter((file) => !/^(?:SE)*$/.test(blockMarkers(file)));
    expect(unclosed).toEqual([]);
  });

  it('keeps every marker out of sight and out of the commands users paste', async () => {
    const exposed = await Promise.all(guidancePages().map((file) => exposedMarkers(file, readRepoFile(file))));
    expect(exposed.flat().map(({ where }) => where)).toEqual([]);
  });

  it.each([
    ['a YAML line that ends in it', '```yaml\nimage: x:v1.2.3  # x-release-please-version\n```', false],
    ['a shell line that ends in it', '```bash\ndocker pull x:v1.2.3  # x-release-please-version\n```', true],
    ['a comment line after a blank line in a block quote', '> Pull it:\n>\n> [//]: # (x-release-please-end)', false],
    ['a comment line indented into a list item', '1. Pull it:\n\n    [//]: # (x-release-please-end)', false],
    ['a comment line that ends a paragraph', 'Pull it:\n[//]: # (x-release-please-end)', true],
    ['an HTML comment', '<!-- x-release-please-start-version -->', true],
    ['a comment line indented into a code block', 'Pull it:\n\n    [//]: # (x-release-please-end)', true],
    ['a comment line indented into a content tab', '=== "Linux / macOS"\n\n    [//]: # (x-release-please-end)', true],
    ['a comment line with another scope', '[//]: # (x-release-please-start-minor)', true],
    ['a comment line in a file with CRLF line endings', 'Pull it:\r\n\r\n[//]: # (x-release-please-end)\r\n', false],
  ])('tells whether %s shows the marker', async (_case, markdown, shown) => {
    const exposed = await exposedMarkers('example.md', markdown);
    expect(exposed.length > 0).toBe(shown);
  });

  it('lists every file with a bumped line as a generic extra file, and no other', () => {
    const bumped = [...new Set(allBumpedLines().map(({ file }) => file))].sort();
    const entries = extraFiles();
    expect(entries.filter((entry) => entry.type !== 'generic')).toEqual([]);
    expect(entries.map((entry) => entry.path).sort()).toEqual(bumped);
  });
});
