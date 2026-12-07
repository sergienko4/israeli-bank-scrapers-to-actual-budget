/**
 * Verification policy for the patch a dependency bump publishes.
 *
 * `.github/workflows/dependency-bump.yml` builds the bump in a job that holds
 * no credentials, because building it installs packages and runs their code.
 * The job that pushes with the release token installs nothing and runs none
 * of that code, so the only thing crossing between the two is a patch. Code
 * running in the first job can rewrite that patch, so the second job treats it
 * as untrusted input and holds it to what a bump can legitimately change:
 *
 * - its shape: plain edits to the four files a bump touches — no new, deleted,
 *   renamed, binary, symlinked or re-moded file, and nothing git would apply
 *   that a reader of the hunks would not see;
 * - package.json and package-lock.json: byte-for-byte what npm itself writes
 *   for the requested version when told to touch only the lockfile and run
 *   nothing, which a third job works out on a clean checkout of the base
 *   before any package code runs, and hands on pinned by digest;
 *   and the lockfile must lock the requested version, with every package it
 *   installs fetched from the public registry and pinned by an integrity hash;
 * - the READMEs: changes only inside the `meta:tech-stack` block, the one
 *   generated block drawn from package.json; every other block renders from
 *   configuration a bump does not touch.
 *
 * Comparing against npm's own output, rather than judging the manifest and
 * lockfile field by field, is what keeps a forged lockfile entry from
 * passing as a bump: an aliased tarball, an extra package nothing depends on
 * whose `bin` shadows a command, or a widened install-script approval all
 * read as plausible edits but are not what npm resolves.
 *
 * Standard library only: this runs in the job holding the token, where
 * nothing from the registry may load.
 *
 * `.github/workflows/dependabot-meta-render.yml` uses the same shape checks
 * for its own patch, which re-renders every generated README block and may
 * touch nothing else: it holds no bump to compare against, so only the
 * READMEs cross, and only their generated blocks may differ.
 */

/** The files a dependency bump may change, and the only ones a patch may name. */
export const BUMP_PATHS = Object.freeze(['package.json', 'package-lock.json', 'README.md', 'README.docker-hub.md']);

/** The files a meta re-render may change: the READMEs its generated blocks live in. */
export const RENDER_PATHS = Object.freeze(['README.md', 'README.docker-hub.md']);

/**
 * The version shape the workflow resolves a request to: exact, with an optional
 * prerelease and no build metadata, which npm strips before saving.
 */
export const RESOLVED_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** The package-name shape the workflow accepts as a dispatch input. */
export const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

/** The files a bump must leave exactly as npm resolves them. */
export const RESOLVED_PATHS = Object.freeze(['package.json', 'package-lock.json']);

/** The only place a bumped lockfile may fetch packages from. */
const PUBLIC_REGISTRY = 'https://registry.npmjs.org/';

/** A `diff --git` header naming the same path on both sides. */
const DIFF_HEADER = /^diff --git a\/(\S+) b\/(\S+)$/;

/** The one extended header a plain edit carries: blob ids and a regular-file mode. */
const PLAIN_INDEX = /^index [0-9a-f]+\.\.[0-9a-f]+ 100644$/;

/** A hunk header with its old and new line counts. */
const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

/** Any header line that records a symlink, wherever it sits in the patch. */
const SYMLINK_HEADER = /^(?:(?:new|deleted) file mode|old mode|new mode|index \S+) 120000$/;

/** Extended headers that mean something other than a plain edit, with why each is refused. */
const REFUSED_HEADERS = [
  [/^new file mode /, 'adds a file'],
  [/^deleted file mode /, 'deletes a file'],
  [/^(?:old|new) mode /, 'changes a file mode'],
  [/^(?:rename|copy) (?:from|to) |^(?:dis)?similarity index /, 'renames or copies a file'],
  [/^Binary files |^GIT binary patch$/, 'makes a binary change'],
];

/** A generated README block, captured so its contents can be set aside. */
const MARKER_BLOCK = /(<!--\s*meta:([a-z][a-z0-9-]*):start\s*-->)[\s\S]*?(<!--\s*meta:\2:end\s*-->)/g;

/** Any generated-block marker, matched as scripts/render-readme-meta.mjs matches them. */
const MARKER = /<!--\s*meta:[a-z][a-z0-9-]*:(?:start|end)\s*-->/g;

/** The generated README blocks a bump re-renders: only these are drawn from package.json. */
const BUMP_BLOCKS = new Set(['tech-stack']);

/**
 * Tells whether a value is a JSON object.
 * @param {unknown} value the value to test
 * @returns {value is Record<string, unknown>} true for a non-array object
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parses a JSON document that must be an object.
 * @param {string} path the file it came from, for the message
 * @param {string} text the file's contents
 * @returns {{ value?: Record<string, unknown>, error?: string }} the object, or why it is unusable
 */
function parseObject(path, text) {
  try {
    const value = JSON.parse(text);
    return isRecord(value) ? { value } : { error: `${path} is not a JSON object` };
  } catch (error) {
    return { error: `${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * Names the reason an extended header line is refused.
 * @param {string} line the header line
 * @returns {string | undefined} the reason, or undefined for a plain blob index
 */
function headerRefusal(line) {
  if (PLAIN_INDEX.test(line)) return undefined;
  const refused = REFUSED_HEADERS.find(([pattern]) => pattern.test(line));
  return refused === undefined ? `has an unexpected header line "${line}"` : refused[1];
}

/**
 * Consumes one hunk, trusting its line counts rather than the look of its lines.
 *
 * git apply reads a hunk by its counts, so a removed line that reads `--- a/x`
 * is content, not a header. Reading it the same way is what keeps this parser
 * and git in agreement about where one file's change ends. A line that is not
 * context, a removal, an addition or a `\ No newline` marker — an empty one
 * included — is refused rather than guessed at, because git may count it
 * differently.
 *
 * @param {string[]} lines the patch lines
 * @param {number} start the index of the `@@` line
 * @returns {{ next: number, error?: string }} the index after the hunk, or what is wrong with it
 */
function readHunk(lines, start) {
  const counts = HUNK_HEADER.exec(lines[start]);
  if (counts === null) return { next: start, error: `has a malformed hunk header "${lines[start]}"` };
  let old = Number(counts[1] ?? 1);
  let next = Number(counts[2] ?? 1);
  let at = start + 1;
  while (old > 0 || next > 0) {
    const line = lines[at];
    if (line === undefined) return { next: at, error: 'ends inside a hunk' };
    const kind = line[0];
    if (kind === ' ' || kind === '-') old -= 1;
    if (kind === ' ' || kind === '+') next -= 1;
    const known = kind === ' ' || kind === '-' || kind === '+' || line.startsWith('\\ ');
    if (!known || old < 0 || next < 0) return { next: at, error: 'has a hunk that does not match its line counts' };
    at += 1;
  }
  while (lines[at]?.startsWith('\\ ')) at += 1;
  return { next: at };
}

/**
 * Consumes one file's change: its header, extended headers and hunks.
 * @param {string[]} lines the patch lines
 * @param {number} start the index of the `diff --git` line
 * @param {readonly string[]} allowed the paths a patch may name
 * @returns {{ next: number, path?: string, error?: string }} where the next file starts, or what is wrong
 */
function readFile(lines, start, allowed) {
  const header = DIFF_HEADER.exec(lines[start]);
  if (header === null || header[1] !== header[2]) return { next: start, error: `has unexpected text at line ${start + 1}` };
  const path = header[1];
  if (!allowed.includes(path)) return { next: start, error: `changes ${path}, which this patch may not touch` };
  let at = start + 1;
  for (; at < lines.length && !lines[at].startsWith('--- '); at += 1) {
    const refusal = headerRefusal(lines[at]);
    if (refusal !== undefined) return { next: at, error: `${path}: ${refusal}` };
  }
  if (lines[at] !== `--- a/${path}` || lines[at + 1] !== `+++ b/${path}`) return { next: at, error: `${path}: has mismatched file headers` };
  at += 2;
  const first = at;
  while (lines[at]?.startsWith('@@')) {
    const hunk = readHunk(lines, at);
    if (hunk.error !== undefined) return { next: hunk.next, error: `${path}: ${hunk.error}` };
    at = hunk.next;
  }
  return at === first ? { next: at, error: `${path}: has no hunks` } : { next: at, path };
}

/**
 * Checks a patch's shape before anything applies it.
 *
 * Every line must belong to a `diff --git` file change on an allowed path that
 * is a plain edit of a regular file, and every hunk must hold exactly the lines
 * its header counts. git apply also accepts text between and around changes,
 * including a traditional diff with no `diff --git` header, so nothing outside
 * that structure is allowed through.
 *
 * @param {string} patch the patch text
 * @param {readonly string[]} allowed the paths a patch may name
 * @returns {string[]} every reason to refuse the patch; empty when it is well formed
 */
export function patchStructureErrors(patch, allowed) {
  const lines = patch.split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (lines.length === 0) return ['the patch is empty'];
  if (lines.some((line) => SYMLINK_HEADER.test(line))) return ['the patch creates or changes a symlink'];
  const seen = new Set();
  for (let at = 0; at < lines.length; ) {
    const file = readFile(lines, at, allowed);
    if (file.error !== undefined) return [`the patch ${file.error}`];
    if (seen.has(file.path)) return [`the patch changes ${file.path} more than once`];
    seen.add(file.path);
    at = file.next;
  }
  return [];
}

/**
 * Checks a file the bump resolves is byte-for-byte what npm resolved for it.
 * @param {string} path the file's repository path
 * @param {{ actual: Uint8Array, expected?: Uint8Array }} contents the patched file, and npm's copy if there is one
 * @param {{ name: string, version: string }} target the requested bump
 * @returns {string[]} why the file cannot be trusted, if it cannot
 */
export function resolvedFileErrors(path, { actual, expected }, target) {
  if (expected === undefined) return [`${path} has no copy resolved by npm to compare against`];
  if (Buffer.compare(actual, expected) === 0) return [];
  return [
    `${path} differs from the one npm resolves for ${target.name}@${target.version} without running package code` +
      ' (re-run the workflow if the registry changed in between)',
  ];
}

/**
 * Checks the lockfile installs the requested version of the requested package.
 * @param {Record<string, unknown>} packages the lockfile's `packages` map
 * @param {{ name: string, version: string }} target the requested bump
 * @returns {string[]} why it does not, if it does not
 */
function lockedVersionErrors(packages, target) {
  const entry = packages[`node_modules/${target.name}`];
  const locked = isRecord(entry) ? entry.version : undefined;
  if (locked === target.version) return [];
  const held = locked === undefined ? `no version of ${target.name}` : `${target.name} at ${JSON.stringify(locked)}`;
  return [`package-lock.json locks ${held}, not the requested ${target.version}`];
}

/**
 * Checks one lockfile entry is fetched from the public registry and pinned by an integrity hash.
 * @param {string} path the entry's key, such as `node_modules/left-pad`
 * @param {unknown} entry the entry
 * @returns {string[]} why npm would install it from anywhere else, or unverified
 */
function sourceErrors(path, entry) {
  const { resolved, integrity } = isRecord(entry) ? entry : {};
  const errors = [];
  if (typeof resolved !== 'string' || !resolved.startsWith(PUBLIC_REGISTRY)) {
    const from = typeof resolved === 'string' ? JSON.stringify(resolved) : 'no recorded source';
    errors.push(`package-lock.json resolves ${path} from ${from}, not ${PUBLIC_REGISTRY}`);
  }
  if (typeof integrity !== 'string' || integrity === '') errors.push(`package-lock.json has no integrity hash for ${path}`);
  return errors;
}

/**
 * Checks the lockfile after the bump: it locks the requested version, and every
 * package it installs comes from the public registry with an integrity hash.
 * A bundled package is exempt because it ships inside its parent's tarball,
 * which the parent's hash covers.
 * @param {string} lockText the lockfile after the bump
 * @param {{ name: string, version: string }} target the requested bump
 * @returns {string[]} every reason the lockfile cannot be trusted
 */
export function lockfileErrors(lockText, target) {
  const lock = parseObject('package-lock.json', lockText);
  if (lock.value === undefined) return [lock.error];
  const packages = isRecord(lock.value.packages) ? lock.value.packages : {};
  const installed = Object.entries(packages).filter(([path, entry]) => path !== '' && !(isRecord(entry) && entry.inBundle === true));
  return [...lockedVersionErrors(packages, target), ...installed.flatMap(([path, entry]) => sourceErrors(path, entry))];
}

/**
 * Lists what `git status` shows after the patch that is not an unstaged edit of an allowed file.
 * @param {readonly string[]} entries `git status --porcelain=v1 -z` entries, such as ` M package.json`
 * @param {readonly string[]} allowed the paths a patch may edit
 * @returns {string[]} one refusal per unexpected entry
 */
export function unexpectedChanges(entries, allowed) {
  return entries
    .filter((entry) => !entry.startsWith(' M ') || !allowed.includes(entry.slice(3)))
    .map((entry) => `the patch left an unexpected change: ${entry}`);
}

/**
 * Tells whether two versions of a README differ only inside the generated blocks a caller expects to be re-rendered.
 * Every marker counts as outside wherever it stands and must survive verbatim and in order: emptying a block would
 * otherwise also discard markers added inside it, which the renderer rejects as nested or unmatched.
 * @param {string} beforeText the README before the change
 * @param {string} afterText the README after it
 * @param {(name: string) => boolean} rerendered whether a block, by name, may change
 * @returns {boolean} true when nothing changed but the contents of those blocks
 */
function onlyBlocksChanged(beforeText, afterText, rerendered) {
  const markers = (text) => JSON.stringify(text.match(MARKER) ?? []);
  const outside = (text) => text.replace(MARKER_BLOCK, (block, start, name, end) => (rerendered(name) ? `${start}${end}` : block));
  return markers(beforeText) === markers(afterText) && outside(beforeText) === outside(afterText);
}

/**
 * Checks a README changed only inside the generated blocks a bump re-renders.
 * @param {string} path the README's path, for the message
 * @param {string} beforeText the README before the bump
 * @param {string} afterText the README after it
 * @returns {string[]} why it changed elsewhere, if it did
 */
export function readmeErrors(path, beforeText, afterText) {
  const kept = onlyBlocksChanged(beforeText, afterText, (name) => BUMP_BLOCKS.has(name));
  return kept ? [] : [`${path} changed outside the meta:tech-stack block a bump re-renders`];
}

/**
 * Checks a README changed only inside its generated blocks, every one of which a meta re-render redraws.
 * Markers count as outside, so a block cannot be widened, renamed or removed, nor gain a marker inside it.
 * @param {string} path the README's path, for the message
 * @param {string} beforeText the README before the re-render
 * @param {string} afterText the README after it
 * @returns {string[]} why it changed elsewhere, if it did
 */
export function renderedReadmeErrors(path, beforeText, afterText) {
  return onlyBlocksChanged(beforeText, afterText, () => true) ? [] : [`${path} changed outside its generated meta: blocks`];
}
