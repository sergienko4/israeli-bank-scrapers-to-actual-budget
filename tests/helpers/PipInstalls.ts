/**
 * Lists the lines the repository runs pip on, and checks the hash-pinned locks pip installs from.
 *
 * `pipLines` reads every script the repository runs: each `run:` step of a workflow or composite action, each
 * package.json script, each git hook, and each shell script and container build file outside `node_modules`, `.git`
 * and Python virtual environments. It lists each line, or `&&` part of one, that names a pip front end. A test pins
 * that list to the approved hash-checked installs, so any other line fails it, a harmless or continued one included.
 * It reads text, not shell: it catches an install written plainly by mistake, not one disguised on purpose, which
 * review catches.
 *
 * `lockFindings` checks a lock those installs read: printable ASCII with no encoding declaration, so pip splits and
 * decodes it as this check does; each line a comment, a blank, or a package pinned with `==` to a release and its
 * sha256 hashes, as pip-compile writes them; and each pin of the `.in` file it is compiled from at the same release.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { parse } from 'yaml';

/** A line, or `&&` part of one, that names pip, and the repository file it runs from. */
export interface IPipLine {
  readonly source: string;
  readonly line: string;
}

/** A script and the repository file it runs from. */
interface IScript {
  readonly source: string;
  readonly script: string;
}

/** Steps of a workflow job or a composite action, as this helper reads them. */
type ISteps = readonly ({ readonly run?: unknown } | null)[];

/** Fields of a workflow or an action definition this helper reads. */
interface IRunner {
  readonly jobs?: Readonly<Record<string, { readonly steps?: ISteps } | null>>;
  readonly runs?: { readonly steps?: ISteps };
}

/** A pip front end: pip, pip3, pip3.12, pipx, pipenv, and the pip of pip-compile, get-pip.py, `python -m pip` and `uv pip`. */
const PIP = /\b(?:pip[\d.]*|pipx|pipenv)\b/;

/** Where a script holds commands this check lists apart: a line end or `&&`. */
const PIECE_END = /\n|&&/;

/** Directories a repository walk never enters: installed packages and git's own files. */
const UNWALKED = new Set(['node_modules', '.git']);

/** The file that marks a directory as a Python virtual environment, which a repository walk never enters either. */
const VENV_MARKER = 'pyvenv.cfg';

/** A character other than printable ASCII or a line feed; pip ends a line at some, such as a carriage return. */
const NOT_ASCII = /[^\n\x20-\x7e]/;

/** An encoding declaration, which pip decodes a lock with when one of its first two lines holds it. */
const ENCODING = /coding[:=]/;

/** A line end at which pip-compile continues a pin or hash onto the next hash, indented four spaces; never a comment's, which pip ends at its line end. */
const HASH_CONTINUATION = /(?<=^[^#\n]*) \\\n {4}(?=--hash=)/gm;

/** A release as pip-compile pins it; no wildcard, variable, archive name or local version. */
const RELEASE = String.raw`\d+(?:\.\d+)*(?:(?:a|b|rc)\d+)?(?:\.post\d+)?(?:\.dev\d+)?`;

/** A lock line once its hashes are joined to it: a comment, a blank, or a package pinned to a release with its hashes. */
const LOCK_LINE = new RegExp(String.raw`^(?:\s*#.*|[A-Za-z0-9][\w.-]*==${RELEASE}(?: --hash=sha256:[0-9a-f]{64})+|)$`);

/** The name and release a lock line pins. */
const LOCK_PIN = /^([A-Za-z0-9][\w.-]*)==(\S+) /;

/** A `.in` line pinning a package with `==` to a release. */
const IN_PIN = new RegExp(String.raw`^([A-Za-z0-9][\w.-]*)==(${RELEASE})$`);

/** A comment, which pip drops from a requirement line: a `#` starting the line or following a blank. */
const COMMENT = /(?:^|\s)#.*$/;

/**
 * Lists each line of a script the repository runs that names pip.
 * @param root - Repository root.
 * @returns Each such line, or `&&` part of one, trimmed, with the file it runs from, in the order read.
 */
export function pipLines(root: string): IPipLine[] {
  return scriptsOf(root).flatMap(({ source, script }) =>
    script
      .split(PIECE_END)
      .map((piece) => piece.trim())
      .filter((piece) => PIP.test(piece))
      .map((line) => ({ source, line })),
  );
}

/**
 * Checks a hash-pinned lock and the `.in` file it is compiled from.
 * @param root - Repository root.
 * @param lock - Repository-relative lock path, ending in `.txt`.
 * @returns Each fault, prefixed with its file: a missing file, a lock pip may split or decode otherwise than this
 * check, each lock line that is not a comment or a hash-pinned package, then each `.in` line that is not a pin
 * or that the lock does not match.
 */
export function lockFindings(root: string, lock: string): string[] {
  const missing = [lock, sourceOf(lock)].filter((file) => !existsSync(join(root, file)));
  if (missing.length > 0) return missing.map((file) => `${file}: missing`);
  const text = readFileSync(join(root, lock), 'utf8');
  const unread = unreadFault(text);
  if (unread !== undefined) return [`${lock}: ${unread}`];
  const lines = text.replace(HASH_CONTINUATION, ' ').split('\n');
  const lineFaults = lines.filter((line) => !LOCK_LINE.test(line)).map((line) => `${lock}: ${line} is not a comment or a hash-pinned package`);
  return [...lineFaults, ...sourceFaults(root, lock, lockPins(lines))];
}

/**
 * Names the `.in` file a lock is compiled from.
 * @param lock - Lock path, ending in `.txt`.
 * @returns The same path ending in `.in`.
 */
function sourceOf(lock: string): string {
  return lock.replace(/\.txt$/, '.in');
}

/**
 * Finds what would let pip read a lock otherwise than this check.
 * @param text - Lock text.
 * @returns The first character that is not printable ASCII or a line feed, else an encoding declaration, else nothing.
 */
function unreadFault(text: string): string | undefined {
  const char = NOT_ASCII.exec(text)?.[0];
  if (char !== undefined) return `holds U+${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}, not printable ASCII`;
  return ENCODING.test(text) ? 'declares an encoding' : undefined;
}

/**
 * Reads the release a lock pins each package at.
 * @param lines - Lock lines, each hash joined to its pin.
 * @returns Each pinned release by PEP 503 normalised package name.
 */
function lockPins(lines: readonly string[]): ReadonlyMap<string, string> {
  const pins = lines.map((line) => LOCK_PIN.exec(line)).filter((pin) => pin !== null);
  return new Map(pins.map(([, name = '', release = '']): [string, string] => [normalised(name), release]));
}

/**
 * Checks each line of the `.in` file a lock is compiled from against the lock.
 * @param root - Repository root.
 * @param lock - Repository-relative lock path.
 * @param pins - The lock's release of each package, by normalised name.
 * @returns A fault for each line, its comment dropped, that is not blank or a pin, or that the lock pins otherwise.
 */
function sourceFaults(root: string, lock: string, pins: ReadonlyMap<string, string>): string[] {
  const source = sourceOf(lock);
  const lines = readFileSync(join(root, source), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.replace(COMMENT, '').trim());
  return lines
    .filter((line) => line !== '')
    .flatMap((line) => {
      const [, name, release] = IN_PIN.exec(line) ?? [];
      if (name === undefined || release === undefined) return [`${source}: ${line} is not a package pinned with ==`];
      return pins.get(normalised(name)) === release ? [] : [`${lock}: does not pin ${name} at ${release}, as ${source} does`];
    });
}

/**
 * Normalises a package name as PEP 503 does.
 * @param name - Package name.
 * @returns It in lower case, each run of `-`, `_` and `.` written as one `-`.
 */
function normalised(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '-');
}

/**
 * Reads every script of a repository that can call pip.
 * @param root - Repository root.
 * @returns Each script with the repository-relative file it runs from.
 */
function scriptsOf(root: string): IScript[] {
  const files = new Set([...filesUnder(root, '.husky', () => true), ...repoFiles(root, (name) => isShell(name) || isBuildFile(name))]);
  return [
    ...stepScripts(root, filesUnder(root, '.github/workflows', (name) => /\.ya?ml$/.test(name))),
    ...stepScripts(root, filesUnder(root, '.github/actions', (name) => /^action\.ya?ml$/.test(name))),
    ...packageScripts(root),
    ...[...files].map((source) => ({ source, script: readFileSync(join(root, source), 'utf8') })),
  ];
}

/**
 * Reports whether a file name is a shell script's.
 * @param name - File name.
 * @returns Whether it ends with `.sh` or `.bash`.
 */
function isShell(name: string): boolean {
  return /\.(?:ba)?sh$/.test(name);
}

/**
 * Reports whether a file name is a container build file's.
 * @param name - File name.
 * @returns Whether it names a Dockerfile or Containerfile, suffixed or not, other than its `.dockerignore`.
 */
function isBuildFile(name: string): boolean {
  return !name.endsWith('.dockerignore') && /^(?:Docker|Container)file|\.(?:docker|container)file$/i.test(name);
}

/**
 * Lists the files anywhere in a repository whose names pass a test, never entering `node_modules`, `.git` or a
 * Python virtual environment, where packages are installed.
 * @param root - Repository root.
 * @param wanted - Tests a file name.
 * @param dir - Repository-relative directory to walk, with `/` separators; the root when empty.
 * @returns Each such file, repository-relative with `/` separators.
 */
function repoFiles(root: string, wanted: (name: string) => boolean, dir = ''): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = dir === '' ? entry.name : `${dir}/${entry.name}`;
    if (entry.isDirectory()) return UNWALKED.has(entry.name) || existsSync(join(root, path, VENV_MARKER)) ? [] : repoFiles(root, wanted, path);
    return entry.isFile() && wanted(entry.name) ? [path] : [];
  });
}

/**
 * Reads the `run:` steps of workflows or action definitions.
 * @param root - Repository root.
 * @param files - Repository-relative workflow or action files.
 * @returns Each step script with the file it runs from.
 */
function stepScripts(root: string, files: readonly string[]): IScript[] {
  return files.flatMap((source) => {
    const runner = parse(readFileSync(join(root, source), 'utf8')) as IRunner | null;
    const steps = [...Object.values(runner?.jobs ?? {}).flatMap((job) => job?.steps ?? []), ...(runner?.runs?.steps ?? [])];
    return steps.flatMap((step) => (typeof step?.run === 'string' ? [{ source, script: step.run }] : []));
  });
}

/**
 * Reads the package.json scripts.
 * @param root - Repository root.
 * @returns Each script, as run from package.json.
 */
function packageScripts(root: string): IScript[] {
  if (!existsSync(join(root, 'package.json'))) return [];
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts?: Readonly<Record<string, string>> };
  return Object.values(manifest.scripts ?? {}).map((script) => ({ source: 'package.json', script }));
}

/**
 * Lists the files under a directory whose names pass a test.
 * @param root - Repository root.
 * @param dir - Repository-relative directory; a missing one has none.
 * @param wanted - Tests a file name.
 * @returns Each such file, repository-relative with `/` separators, in name order.
 */
function filesUnder(root: string, dir: string, wanted: (name: string) => boolean): string[] {
  if (!existsSync(join(root, dir))) return [];
  return readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && wanted(entry.name))
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort((a, b) => a.localeCompare(b));
}
