#!/usr/bin/env node
/**
 * scripts/verify-bump-patch.mjs
 *
 * Applies a dependency-bump patch to a clean checkout, and only if the result
 * is a change a bump can legitimately make. The policy, and why the job that
 * holds the release token needs it, lives in scripts/bump-patch-logic.mjs;
 * this file reads the inputs, drives git and reports.
 *
 * Usage, from the root of the checkout the patch applies to:
 *   node verify-bump-patch.mjs --mode dependency-bump \
 *     --package <name> --version <exact version> --patch <file> --expect <dir>
 *
 * `--expect` names a directory outside the checkout holding the package.json
 * and package-lock.json npm wrote for the same request on a clean copy of the
 * same base, with nothing run but npm's own resolution and the install-script
 * pin rotation.
 *
 * Steps, each of which must pass before the next runs:
 *   1. the checkout has no changed, untracked or ignored files
 *   2. the patch's shape is a plain edit of allowed files
 *   3. `git apply` applies it, all or nothing
 *   4. the checkout has no change except edits to allowed files
 *   5. the patch changes the manifest or lockfile, both are byte-for-byte
 *      npm's, the lockfile locks the requested version and fetches every
 *      package from the public registry with an integrity hash, and every
 *      other changed file passes its rule
 *
 * Exits 0 silently with the patch applied. Exits 1 with each reason on stderr
 * otherwise; after a refusal at step 4 or 5 the patch stays applied, so the
 * caller must stop rather than commit.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import {
  BUMP_PATHS,
  PACKAGE_NAME,
  RESOLVED_PATHS,
  RESOLVED_VERSION,
  lockfileErrors,
  patchStructureErrors,
  readmeErrors,
  resolvedFileErrors,
  unexpectedChanges,
} from './bump-patch-logic.mjs';

/**
 * The policy each mode enforces. A mode names which workflow's patch this is:
 * the paths its patch may edit, and which of them must match npm's own copy.
 */
const MODES = Object.freeze({
  'dependency-bump': { paths: BUMP_PATHS, resolved: RESOLVED_PATHS },
});

/** The content rule for each changed file that npm does not write. */
const CONTENT_RULES = Object.freeze({
  'README.md': (before, after) => readmeErrors('README.md', before, after),
  'README.docker-hub.md': (before, after) => readmeErrors('README.docker-hub.md', before, after),
});

/**
 * Reads and validates the command line.
 * @returns {{ mode: { paths: readonly string[], resolved: readonly string[] }, patch: string, expect: string, target: { name: string, version: string } }} the request
 * @throws {Error} when an argument is missing, unknown or malformed
 */
function readRequest() {
  const names = ['mode', 'package', 'version', 'patch', 'expect'];
  const { values } = parseArgs({ options: Object.fromEntries(names.map((name) => [name, { type: 'string' }])), strict: true });
  const mode = Object.hasOwn(MODES, values.mode ?? '') ? MODES[values.mode] : undefined;
  if (mode === undefined) throw new Error(`--mode must be one of: ${Object.keys(MODES).join(', ')}`);
  if (!PACKAGE_NAME.test(values.package ?? '')) throw new Error('--package must be an npm package name');
  if (!RESOLVED_VERSION.test(values.version ?? '')) throw new Error('--version must be one exact published version');
  if (values.patch === undefined) throw new Error('--patch is required');
  if (!values.expect) throw new Error('--expect is required');
  return { mode, patch: values.patch, expect: values.expect, target: { name: values.package, version: values.version } };
}

/**
 * Runs git at the checkout root.
 * @param {string} root the checkout root
 * @param {string[]} args git arguments
 * @param {string} [input] text for git's standard input
 * @returns {string} git's standard output
 */
function git(root, args, input) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
}

/**
 * Lists every changed, untracked and ignored path in the checkout.
 * @param {string} root the checkout root
 * @returns {string[]} porcelain entries such as ` M package.json`
 */
function changes(root) {
  return git(root, ['status', '--porcelain=v1', '-z', '--ignored', '--untracked-files=all']).split('\0').filter(Boolean);
}

/**
 * Checks the files npm writes against npm's own copies, and the rest against their rules.
 * @param {string} root the checkout root
 * @param {readonly string[]} changed the paths the patch edited
 * @param {{ mode: { resolved: readonly string[] }, expect: string, target: { name: string, version: string } }} request the request
 * @returns {string[]} every refusal
 */
function contentErrors(root, changed, { mode, expect, target }) {
  const resolved = mode.resolved.flatMap((path) => {
    const copy = join(expect, path);
    const contents = { actual: readFileSync(join(root, path)), expected: existsSync(copy) ? readFileSync(copy) : undefined };
    return resolvedFileErrors(path, contents, target);
  });
  const others = changed.filter((path) => !mode.resolved.includes(path))
    .flatMap((path) => CONTENT_RULES[path](git(root, ['show', `HEAD:${path}`]), readFileSync(join(root, path), 'utf8')));
  const bumps = changed.some((path) => mode.resolved.includes(path)) ? [] : [`the patch changes neither ${mode.resolved.join(' nor ')}, so it bumps nothing`];
  return [...bumps, ...resolved, ...lockfileErrors(readFileSync(join(root, 'package-lock.json'), 'utf8'), target), ...others];
}

/**
 * Resolves a path through any symlinks, including one that does not exist yet.
 * @param {string} path the path
 * @returns {string} its real location
 */
function realPath(path) {
  const absolute = resolve(path);
  if (existsSync(absolute)) return realpathSync(absolute);
  const parent = dirname(absolute);
  return parent === absolute ? absolute : join(realPath(parent), basename(absolute));
}

/**
 * Tells whether a directory is the checkout or inside it, where npm's copies would be the patched files themselves.
 * @param {string} root the checkout root
 * @param {string} dir the directory to test
 * @returns {boolean} true when `dir` is `root` or below it
 */
function isWithin(root, dir) {
  const path = relative(realPath(root), realPath(dir));
  return path === '' || (!isAbsolute(path) && path.split(/[\\/]/)[0] !== '..');
}

/**
 * Verifies and applies the patch.
 * @returns {string[]} every refusal; empty when the patch is applied and acceptable
 */
function verify() {
  const request = readRequest();
  const { mode: { paths }, patch } = request;
  const root = git(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
  if (isWithin(root, request.expect)) return ['--expect must name a directory outside the checkout, or the patched files would be compared with themselves'];
  if (changes(root).length > 0) return ['the checkout is not clean, so the result could not be told apart from the patch'];
  const text = readFileSync(patch, 'utf8');
  const shape = patchStructureErrors(text, paths);
  if (shape.length > 0) return shape;
  git(root, ['apply', '--whitespace=nowarn'], text);
  const after = changes(root);
  const stray = unexpectedChanges(after, paths);
  if (stray.length > 0) return stray;
  return contentErrors(root, after.map((entry) => entry.slice(3)), request);
}

try {
  const errors = verify();
  for (const error of errors) process.stderr.write(`verify-bump-patch: refused: ${error}\n`);
  process.exitCode = errors.length > 0 ? 1 : 0;
} catch (error) {
  const detail = error instanceof Error ? (error.stderr || error.message) : String(error);
  process.stderr.write(`verify-bump-patch: refused: ${String(detail).trim()}\n`);
  process.exitCode = 1;
}
