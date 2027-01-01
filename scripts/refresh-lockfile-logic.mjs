/**
 * Lockfile canonicality policy — pure, testable logic behind the guard that
 * keeps `package-lock.json` trustworthy.
 *
 * Background: an `npm install` run behind a corporate mirror does not just
 * change versions. It rewrites every `resolved` URL to point at the mirror
 * (`*.pkgs.visualstudio.com`, `packagefeedproxy.microsoft.io`) and, for a
 * subset of packages, substitutes the legacy `sha1-` checksum npm published
 * years ago for the `sha512-` one npm records today. A lockfile in that state
 * is poisoned in two distinct ways: CI installs would be sourced from a host
 * no one outside the corporate network can reach, and the weaker hash removes
 * the tamper-evidence npm relies on.
 *
 * `.github/workflows/dependency-bump.yml` already states the principle this
 * module enforces — dependency work belongs on a runner, "where npm resolves
 * and verifies the tarball itself rather than trusting a hand-edited
 * lockfile". That is a convention, and a convention cannot detect its own
 * violation. This module is the enforcement half: it answers "is this
 * lockfile something npm produced against the public registry?" so CI can
 * reject the answer "no" mechanically instead of relying on review.
 */

import { ALWAYS_AGE_EXEMPT, MIN_RELEASE_AGE_DAYS, needsReview } from './override-floor-logic.mjs';

/**
 * The only registry a tarball in this repository may resolve from.
 *
 * The trailing slash is load-bearing. Without it a lookalike host such as
 * `registry.npmjs.org.evil.com` would satisfy a prefix test, which is exactly
 * the substitution this guard exists to catch.
 */
export const CANONICAL_REGISTRY = 'https://registry.npmjs.org/';

/**
 * Integrity algorithms npm still considers tamper-evident.
 *
 * npm emits `sha512-` today. `sha384-` is accepted because npm's own
 * verification treats it as strong; anything else — in practice the `sha1-`
 * hashes the corporate mirror serves — is a downgrade and is rejected.
 */
const STRONG_INTEGRITY_PATTERN = /^sha(?:512|384)-/;

/** The URL schemes over which npm downloads a tarball. */
const HTTP_PROTOCOLS = new Set(['http:', 'https:']);

/** Reports whether a value is a JSON object rather than an array or scalar. */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Renders an unknown thrown value as a message without leaking `any`. */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Parses a lockfile document, failing loudly rather than silently passing.
 *
 * A malformed lockfile must not audit clean: that would turn the guard into a
 * rubber stamp on precisely the corrupt input it is meant to stop.
 */
function parseLockfile(lockText) {
  try {
    return JSON.parse(lockText);
  } catch (error) {
    throw new Error(`package-lock.json is not valid JSON: ${errorMessage(error)}`);
  }
}

/** Lists the `[path, entry]` pairs of every package a parsed lockfile records. */
function recordedEntries(parsed) {
  const packages = isRecord(parsed) && isRecord(parsed.packages) ? parsed.packages : {};
  return Object.entries(packages).filter(([, entry]) => isRecord(entry));
}

/** Lists the `[path, entry]` pairs of every package recorded in a lockfile. */
function packageEntries(lockText) {
  return recordedEntries(parseLockfile(lockText));
}

/**
 * Lists the `[path, entry]` pairs of every package recorded in a lockfile
 * that is compared with another. A lockfile with no `packages` map, as
 * lockfileVersion 1 writes it, is refused: read as an empty tree, it would
 * pass every comparison.
 */
function comparedEntries(lockText) {
  const parsed = parseLockfile(lockText);
  if (!isRecord(parsed?.packages)) {
    throw new Error('package-lock.json has no packages map; lockfileVersion 2 or later is required');
  }
  return recordedEntries(parsed);
}

/**
 * Reads the version a lockfile entry records. An entry with no version, or no
 * entry at all, reads as `undefined`.
 *
 * npm writes every version as a string, so any other value means the lockfile
 * is corrupt, and it is refused just as `parseLockfile` refuses invalid JSON.
 * No reading of such a value is safe: coerced, `["1.0.2"]` passes as a
 * release; as text, `2` equals the string `"2"`; as missing, two different
 * values compare equal.
 *
 * @param {Record<string, unknown> | undefined} entry The lockfile entry.
 * @param {string} path The entry's lockfile path, named in the error.
 * @returns {string | undefined} The recorded version.
 */
function recordedVersion(entry, path) {
  const version = entry?.version;
  if (version === undefined || typeof version === 'string') return version;
  throw new Error(`package-lock.json records a version that is not a string at ${JSON.stringify(path)}`);
}

/**
 * Reports whether a `resolved` value is an HTTP(S) download as npm reads it.
 *
 * npm parses the value as a WHATWG URL, which ignores the scheme's case and
 * accepts `https:host/x`, `https:/host/x` and backslashes. Parsing it the same
 * way keeps every spelling npm downloads from skipping the checks below.
 */
function isHttpUrl(resolved) {
  return typeof resolved === 'string' && URL.canParse(resolved) && HTTP_PROTOCOLS.has(new URL(resolved).protocol);
}

/**
 * Reports whether a `resolved` value points somewhere other than public npm.
 *
 * Only HTTP(S) downloads are judged. `file:`, `link:` and `git+` sources have
 * no registry to be wrong about, so flagging them would be noise. The host is
 * judged on the raw text: any spelling but the canonical prefix is flagged,
 * so a repair leaves exactly one form in the lockfile.
 */
function isForeignRegistryUrl(resolved) {
  return isHttpUrl(resolved) && !resolved.startsWith(CANONICAL_REGISTRY);
}

/**
 * Reports whether an entry's integrity is weaker than npm's current default.
 *
 * A registry tarball recorded with no integrity at all is the weakest case:
 * npm would install it unverified. Entries that resolve elsewhere (`file:`,
 * `link:`, `git+`) or not at all (bundled packages) legitimately carry none.
 */
function isWeakIntegrity(entry) {
  if (typeof entry.integrity === 'string') return !STRONG_INTEGRITY_PATTERN.test(entry.integrity);
  return isHttpUrl(entry.resolved);
}

/** Lists every package whose tarball resolves from outside public npm. */
export function findForeignRegistryEntries(lockText) {
  return packageEntries(lockText)
    .filter(([, entry]) => isForeignRegistryUrl(entry.resolved))
    .map(([path, entry]) => ({ path, resolved: entry.resolved }));
}

/**
 * Lists every package recorded with a downgraded integrity hash, or a
 * registry tarball with none. A missing hash is reported as `''`.
 */
export function findWeakIntegrities(lockText) {
  return packageEntries(lockText)
    .filter(([, entry]) => isWeakIntegrity(entry))
    .map(([path, entry]) => ({ path, integrity: typeof entry.integrity === 'string' ? entry.integrity : '' }));
}

/**
 * Derives the package name from a lockfile entry path.
 *
 * Nested installs repeat the marker (`node_modules/a/node_modules/b`), so the
 * name is whatever follows the final one. Scoped names keep their `@scope/`
 * prefix because it is part of the registry path.
 */
function packageNameFromPath(entryPath) {
  const marker = 'node_modules/';
  const index = entryPath.lastIndexOf(marker);
  return index === -1 ? entryPath : entryPath.slice(index + marker.length);
}

/** Whether a lockfile path lies outside `node_modules`, as a workspace folder does. */
function isWorkspacePath(entryPath) {
  return !entryPath.includes('node_modules/');
}

/**
 * Names the package installed at a lockfile path: its folder name or, for an
 * `npm:` alias, the package recorded on its entry. A path outside
 * `node_modules`, such as a workspace folder, is named by its path behind a
 * `workspace:` prefix, which no registry name can carry (an npm name is
 * URL-safe, so it never holds `:`). A workspace's version and dependencies
 * are the project's own, never a release of a registry package, even one
 * whose name matches the workspace's root-level folder.
 */
function installedPackage(entryPath, entry) {
  if (isWorkspacePath(entryPath)) return `workspace:${entryPath}`;
  return typeof entry?.name === 'string' ? entry.name : packageNameFromPath(entryPath);
}

/**
 * Whether two lockfile entries at the same path, either possibly missing,
 * install the same package, so the path still holds one package's copy.
 */
function samePackage(entryPath, earlier, later) {
  if (earlier === undefined || later === undefined) return false;
  return installedPackage(entryPath, earlier) === installedPackage(entryPath, later);
}

/**
 * Builds the public-registry URL for a package's tarball.
 *
 * The name is taken from the lockfile entry path rather than parsed out of
 * the mirror URL. Mirrors nest packages under arbitrary prefixes, and a
 * scoped name would be ambiguous to recover from the URL alone; the entry
 * path is unambiguous by construction. The file name comes from the parsed
 * URL, which drops any query and reads a backslash as a slash, as npm does.
 */
function canonicalUrlFor(entryPath, resolved) {
  const file = new URL(resolved).pathname.split('/').pop();
  return `${CANONICAL_REGISTRY}${packageNameFromPath(entryPath)}/-/${file}`;
}

/**
 * Matches each `"resolved": "…"` member of the raw lockfile text, capturing
 * the key with its spacing and the still-encoded string value.
 */
const RESOLVED_MEMBER = /("resolved"\s*:\s*)("(?:[^"\\]|\\.)*")/g;

/**
 * Rewrites every mirror-sourced `resolved` URL back to the public registry.
 *
 * The substitution runs over the raw text, not a re-serialised object, so
 * npm's exact formatting survives. Re-serialising would reformat the whole
 * file and bury the real change in tens of thousands of noise lines. Each
 * value is decoded before it is compared, so however the file escapes a URL
 * (`\/`, `\u0068`, a backslash) the whole value is still found and replaced.
 */
export function canonicalizeRegistryUrls(lockText) {
  const canonical = new Map(
    findForeignRegistryEntries(lockText).map(({ path, resolved }) => [resolved, canonicalUrlFor(path, resolved)]),
  );
  let replaced = 0;
  const text = lockText.replace(RESOLVED_MEMBER, (member, key, encoded) => {
    const url = canonical.get(JSON.parse(encoded));
    if (url === undefined) return member;
    replaced += 1;
    return `${key}${JSON.stringify(url)}`;
  });
  return { text, replaced };
}

/**
 * Why a repaired lockfile still carries hashes this tool has not checked.
 *
 * Rewriting `resolved` does not re-derive `integrity`, and deliberately so.
 * Verifying a hash means hashing the public tarball, which is precisely what a
 * mirrored machine cannot fetch — the condition that makes the repair
 * necessary in the first place. Fetching a replacement hash from the registry
 * would not be a stronger check but a weaker one: it would overwrite the only
 * evidence that the mirror served different bytes, turning a loud `npm ci`
 * failure into a silent divergence between what was installed here and what
 * ships. Leaving the mirror's hash in place keeps that failure loud.
 */
const INTEGRITY_CAVEAT = [
  'Their integrity hashes came from the mirror and are NOT verified here:',
  'checking one means hashing the public tarball, which is the very thing a',
  'mirrored machine cannot fetch. Replacing them with registry-supplied hashes',
  'would erase the evidence that the mirror served different bytes, so they are',
  'left as-is on purpose. `npm ci` in CI verifies them against the real tarball.',
  'An EINTEGRITY failure there means the bytes differed — re-run the "Lockfile',
  'refresh" workflow rather than repairing again locally.',
];

/**
 * Reports what the repair changed, without overstating what it proved.
 *
 * The count alone reads like a clean bill of health, which would leave a
 * maintainer baffled when CI later rejects the very file this tool just called
 * repaired. Naming the unverified part here is what makes that outcome
 * predictable instead of surprising.
 */
export function formatRepairSummary(replaced) {
  const headline = `Rewrote ${replaced} mirror-sourced registry URL(s).`;
  return replaced === 0 ? headline : [headline, '', ...INTEGRITY_CAVEAT].join('\n');
}

/** Judges a lockfile against both canonicality rules at once. */
export function auditLockfile(lockText) {
  const foreignRegistries = findForeignRegistryEntries(lockText);
  const weakIntegrities = findWeakIntegrities(lockText);
  const ok = foreignRegistries.length === 0 && weakIntegrities.length === 0;
  return { ok, foreignRegistries, weakIntegrities };
}

/**
 * Indexes package versions by lockfile path, restricted to one dependency kind.
 *
 * The root entry is skipped: it records the project itself, so its `version`
 * tracks releases rather than dependency drift and would report a change on
 * every version bump. A lockfile with no `packages` map is refused, as
 * `comparedEntries` refuses it.
 */
function versionIndex(lockText, wantDev) {
  const named = comparedEntries(lockText).filter(([path]) => path !== '');
  const matching = named.filter(([, entry]) => (entry.dev === true) === wantDev);
  return new Map(matching.map(([path, entry]) => [path, recordedVersion(entry, path)]));
}

/** Lists every path whose pinned version differs between two indexes. */
function diffVersions(before, after) {
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
  return paths
    .map((path) => ({ path, from: before.get(path), to: after.get(path) }))
    .filter((change) => change.from !== change.to);
}

/**
 * Describes what a lockfile refresh changed and how it must be committed.
 *
 * A transitive runtime pin is installed into the published Docker image just
 * as literally as a direct dependency, so a change to one has to reach users
 * through a release. `.github/workflows/lockfile-refresh.yml` therefore takes
 * its commit type from here rather than hard-coding `chore`, which would let
 * a runtime change ship silently — the precise failure
 * scripts/release-signal-logic.mjs exists to prevent. A lockfile with no
 * `packages` map is refused, as `comparedEntries` refuses it.
 */
export function summarizeRefresh(beforeText, afterText) {
  const runtimeChanges = diffVersions(versionIndex(beforeText, false), versionIndex(afterText, false));
  const devChanges = diffVersions(versionIndex(beforeText, true), versionIndex(afterText, true));
  const commitType = runtimeChanges.length > 0 ? 'fix' : 'chore';
  const counts = `${runtimeChanges.length} runtime and ${devChanges.length} dev`;
  const title = `${commitType}(deps): refresh ${counts} lockfile pins`;
  const hasChanges = runtimeChanges.length + devChanges.length > 0;
  return { runtimeChanges, devChanges, commitType, title, hasChanges };
}

const SEMVER_CORE = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;

/**
 * Returns the semver component whose change signals a breaking release:
 * major for `>=1`, minor for `0.x`, patch for `0.0.x`. Returns `undefined`
 * for a version this module cannot parse.
 */
function breakingKey(version) {
  const match = SEMVER_CORE.exec(version ?? '');
  if (match === null) return undefined;
  const [, major, minor, patch] = match;
  if (major !== '0') return `${major}`;
  if (minor !== '0') return `0.${minor}`;
  return `0.0.${patch}`;
}

/** Whether moving between two pinned versions crosses a breaking boundary. */
function crossesBreakingBoundary(change) {
  const fromKey = breakingKey(change.from);
  const toKey = breakingKey(change.to);
  if (fromKey === undefined || toKey === undefined) return true;
  return fromKey !== toKey;
}

const NUMBER = String.raw`0|[1-9]\d*`;
const PRERELEASE_ID = String.raw`(?:${NUMBER}|\d*[A-Za-z-][0-9A-Za-z-]*)`;
const BUILD_ID = '[0-9A-Za-z-]+';

/**
 * A SemVer 2.0.0 version, as the grammar at https://semver.org/ defines it,
 * capturing the major, minor and patch numbers and the prerelease tag.
 */
const SEMVER_PARTS = new RegExp(
  String.raw`^(${NUMBER})\.(${NUMBER})\.(${NUMBER})` +
    String.raw`(?:-(${PRERELEASE_ID}(?:\.${PRERELEASE_ID})*))?` +
    String.raw`(?:\+${BUILD_ID}(?:\.${BUILD_ID})*)?$`,
);
const DIGITS = /^\d+$/;

/** Orders two strings of digits by the numbers they spell, at any size. */
function compareNumbers(a, b) {
  const left = BigInt(a);
  const right = BigInt(b);
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/**
 * Orders two prerelease identifiers as semver does: numeric ones by value,
 * below any alphanumeric one, and alphanumeric ones in ASCII order.
 */
function compareIdentifier(a, b) {
  const aNumeric = DIGITS.test(a);
  const bNumeric = DIGITS.test(b);
  if (aNumeric && bNumeric) return compareNumbers(a, b);
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Orders two prerelease tags as semver does. A release, which has none,
 * ranks above any of its prereleases; tags compare identifier by identifier,
 * and one that runs on past an equal start ranks higher.
 * See https://semver.org/#spec-item-11
 */
function comparePrerelease(a, b) {
  if (a === b) return 0;
  if (a === undefined) return 1;
  if (b === undefined) return -1;
  const left = a.split('.');
  const right = b.split('.');
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    const order = compareIdentifier(left[index], right[index]);
    if (order !== 0) return order;
  }
  return left.length - right.length;
}

/**
 * Whether moving from version `from` to `to` lowers a pin in semver
 * precedence, where build metadata never orders. A version never moves from
 * itself; otherwise one that is not valid semver counts as lower: an unknown
 * move is never read as safe.
 */
function movesBack(from, to) {
  if (from === to) return false;
  const before = SEMVER_PARTS.exec(from ?? '');
  const after = SEMVER_PARTS.exec(to ?? '');
  if (before === null || after === null) return true;
  for (const part of [1, 2, 3]) {
    const order = compareNumbers(after[part], before[part]);
    if (order !== 0) return order < 0;
  }
  return comparePrerelease(after[4], before[4]) < 0;
}

/**
 * Indexes a lockfile by path: every entry, root included, and the version of
 * every non-root entry. The root records the project itself, so it has no
 * version worth comparing but its declared dependencies still matter.
 *
 * A lockfile with no `packages` map is refused, as `comparedEntries`
 * refuses it.
 */
function lockIndex(lockText) {
  const entries = new Map(comparedEntries(lockText));
  const named = [...entries].filter(([path]) => path !== '');
  return { entries, versions: new Map(named.map(([path, entry]) => [path, recordedVersion(entry, path)])) };
}

/** Every field through which a lockfile entry declares a package it loads. */
const DEPENDENCY_FIELDS = [
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
  'devDependencies',
];

/** Lists the package names a lockfile entry declares in any dependency field. */
function declaredNames(entry) {
  return DEPENDENCY_FIELDS.filter((field) => isRecord(entry[field])).flatMap((field) =>
    Object.keys(entry[field]),
  );
}

/**
 * Lists the directories node searches from a consumer, nearest first.
 *
 * Every ancestor folder is a candidate, not only the ones npm installed a
 * package into: a nested workspace such as `packages/a/sub` also reaches
 * `packages/a/node_modules`. Folders already named `node_modules` are
 * skipped, exactly as node does, because `node_modules/node_modules` is
 * never searched.
 * See https://nodejs.org/api/modules.html#loading-from-node_modules-folders
 */
function lookupChain(consumerPath) {
  const parts = consumerPath === '' ? [] : consumerPath.split('/');
  const chain = [];
  for (let end = parts.length; end > 0; end -= 1) {
    if (parts[end - 1] !== 'node_modules') chain.push(parts.slice(0, end).join('/'));
  }
  return [...chain, ''];
}

/** Lists the paths node tries for `name` from a consumer at `consumerPath`, nearest first. */
function candidatePaths(consumerPath, name) {
  return lookupChain(consumerPath).map((base) =>
    base === '' ? `node_modules/${name}` : `${base}/node_modules/${name}`,
  );
}

/** Finds the lockfile path node would load for `name` when `consumerPath` requires it. */
function resolvePath(entries, consumerPath, name) {
  return candidatePaths(consumerPath, name).find((candidate) => entries.has(candidate));
}

/**
 * Follows npm `link` entries to the folder they stand for.
 *
 * A link records no version of its own; `resolved` names the entry that
 * holds the real package. Returns `undefined` for a cycle or a link with no
 * `resolved`, so the caller keeps the link itself, whose missing version is
 * never read as safe.
 * See https://docs.npmjs.com/cli/v11/configuring-npm/package-lock-json#packages
 */
function followLink(entries, path) {
  const seen = new Set();
  let current = path;
  while (entries.get(current)?.link === true && !seen.has(current)) {
    seen.add(current);
    const target = entries.get(current).resolved;
    if (typeof target !== 'string') return undefined;
    current = target;
  }
  return seen.has(current) ? undefined : current;
}

/**
 * Finds the copy of `name` that a consumer at `consumerPath` loads, or
 * `undefined` when nothing on its lookup chain provides it. A link is
 * reported as the folder it points at, which carries the real version.
 * `pkg` names the package installed there, as `installedPackage` does.
 */
function resolvedCopy(index, consumerPath, name) {
  const found = resolvePath(index.entries, consumerPath, name);
  if (found === undefined) return undefined;
  const path = followLink(index.entries, found) ?? found;
  const entry = index.entries.get(path);
  return { path, version: recordedVersion(entry, path), pkg: installedPackage(path, entry) };
}

/**
 * Lists the earlier copies of a package on the same breaking line as
 * `version`. A version that does not parse has no line and matches none,
 * so the caller falls back to every copy rather than guessing.
 */
function sameLineCopies(copies, version) {
  const line = breakingKey(version);
  if (line === undefined) return [];
  return [...copies]
    .filter(([prior]) => breakingKey(prior) === line)
    .flatMap(([, paths]) => paths);
}

/**
 * Picks the earlier copies closest to `version`: the same version first,
 * then the same major line, any version after that. A different major line
 * is a different release whose dependencies say nothing about this one, so
 * it is consulted only when nothing closer exists.
 */
function closestCopies(copies, version) {
  const same = copies.get(version);
  if (same !== undefined) return same;
  const line = sameLineCopies(copies, version);
  return line.length > 0 ? line : [...copies.values()].flat();
}

/** Keeps the earlier copies installed under the folder name `folder`. */
function copiesInFolder(copies, folder) {
  const kept = new Map();
  for (const [version, paths] of copies) {
    const inFolder = paths.filter((path) => packageNameFromPath(path) === folder);
    if (inFolder.length > 0) kept.set(version, inFolder);
  }
  return kept;
}

/**
 * Lists the paths a consumer occupied before the refresh.
 *
 * A path that held the same package on both sides is the consumer itself.
 * Otherwise npm moved the consumer — hoisted it, nested it anew or put it
 * where another package was — so its earlier copies are the copies of the
 * package installed there, closest version first. Those under the same
 * folder name come first, as before; an `npm:` alias of the package under
 * another name belongs to another dependant, so it counts only when no such
 * copy exists. A package absent before the refresh has no earlier copy and
 * yields none.
 */
function priorConsumers(before, consumer, afterEntry) {
  if (samePackage(consumer, before.entries.get(consumer), afterEntry)) return [consumer];
  const copies = before.byName.get(installedPackage(consumer, afterEntry));
  if (copies === undefined) return [];
  const inFolder = copiesInFolder(copies, packageNameFromPath(consumer));
  return closestCopies(inFolder.size > 0 ? inFolder : copies, recordedVersion(afterEntry, consumer));
}

/** Whether moving from version `from` to `to` crosses a breaking boundary. */
function breaksFrom(from, to) {
  return from !== to && crossesBreakingBoundary({ from, to });
}

/**
 * Whether a dependency name breaks between the copy it loaded and the one it
 * loads now. A swap between a workspace and a registry copy always does: the
 * workspace's version is the project's own, so the two never compare.
 */
function bindingBreaks(bound, wanted) {
  if (isWorkspacePath(bound.path) !== isWorkspacePath(wanted.path)) return true;
  return breaksFrom(bound.version, wanted.to);
}

/**
 * Finds the version one earlier copy of a consumer broke from, for the
 * dependency it now loads as `wanted.name`: package `wanted.pkg` at
 * `wanted.path`, version `wanted.to`. Only what the copy declared counts: a
 * dependency the refresh added has nothing to break from, so it is never
 * compared against an unrelated copy that happened to sit on the old lookup
 * chain.
 *
 * A dependency declared under the same name is compared as is, except that
 * a swap between a workspace and a registry copy breaks whatever the
 * versions. Unless it loaded the same package, every dependency the copy
 * declared on that package is consulted too, because a consumer can swap a
 * dependency for an `npm:` alias of it, or back. Those break only together:
 * a major the copy already loaded through another name is not new to it.
 *
 * The version comes back as `{ from }`, or `undefined` when nothing broke: a
 * copy with no recorded version, such as a link to an unversioned workspace
 * or to a missing folder, breaks from `undefined`, which must still count.
 */
function priorBreak(before, prior, wanted) {
  const declared = declaredNames(before.entries.get(prior));
  const bound = declared.includes(wanted.name) ? resolvedCopy(before, prior, wanted.name) : undefined;
  if (bound !== undefined && bindingBreaks(bound, wanted)) return { from: bound.version };
  if (bound?.pkg === wanted.pkg) return undefined;
  const kin = declared
    .map((name) => resolvedCopy(before, prior, name))
    .filter((copy) => copy?.pkg === wanted.pkg)
    .map((copy) => copy.version);
  const broke = kin.length > 0 && kin.every((from) => breaksFrom(from, wanted.to));
  return broke ? { from: kin[0] } : undefined;
}

/**
 * Whether a dependency name that loaded a held package, always a registry
 * copy, moved back: to a lower release of that package, or to a workspace
 * in its place, whatever the versions, since a workspace's version is never
 * a release of the registry package.
 */
function bindingLowers(bound, wanted) {
  if (isWorkspacePath(wanted.path)) return true;
  return bound.pkg === wanted.pkg && movesBack(bound.version, wanted.to);
}

/**
 * Finds the release of a held package that one earlier copy of a consumer
 * loaded above the dependency it now loads as `wanted.name`: package
 * `wanted.pkg` at `wanted.path`, version `wanted.to`. `before.held` is the
 * set of held packages. As in `priorBreak`, only what the copy declared
 * counts.
 *
 * A dependency declared under the same name on a held package is compared
 * as `bindingLowers` compares it. Unless it loaded the same package, every
 * dependency the copy declared on the held package it now loads is
 * consulted too, because a consumer can swap a dependency for an `npm:`
 * alias of it, or back. Unlike a major, one release the new copy sits below
 * is enough: a parent's new release can pin a held package lower under a
 * new name while it drops the name that loaded it higher.
 *
 * The release comes back as `{ from }`, or `undefined` when nothing moved
 * back.
 */
function priorLowering(before, prior, wanted) {
  const declared = declaredNames(before.entries.get(prior));
  const bound = declared.includes(wanted.name) ? resolvedCopy(before, prior, wanted.name) : undefined;
  if (bound !== undefined && before.held.has(bound.pkg) && bindingLowers(bound, wanted)) {
    return { from: bound.version };
  }
  if (bound?.pkg === wanted.pkg || !before.held.has(wanted.pkg)) return undefined;
  const lower = declared
    .map((name) => resolvedCopy(before, prior, name))
    .filter((copy) => copy?.pkg === wanted.pkg)
    .map((copy) => copy.version)
    .filter((from) => movesBack(from, wanted.to));
  return lower.length > 0 ? { from: lower[0] } : undefined;
}

/**
 * Describes a consumer's copy of `name` when `request.judge` flags it
 * against what an earlier copy of that consumer loaded.
 *
 * A moved consumer can have several earlier copies that loaded different
 * releases, and nothing in the lockfile says which one npm kept. The check
 * fails closed: one earlier copy the judge flags is enough, and the change
 * reports the version the judge names.
 */
function consumerChange(before, after, request) {
  const target = resolvedCopy(after, request.consumer, request.name);
  if (target === undefined) return undefined;
  const wanted = { name: request.name, pkg: target.pkg, path: target.path, to: target.version };
  const flagged = request.priors
    .map((prior) => request.judge(before, prior, wanted))
    .find((result) => result !== undefined);
  return flagged === undefined ? undefined : { path: target.path, from: flagged.from, to: target.version };
}

/**
 * Lists the copies that consumers present before the refresh now load and
 * `judge` flags. `judge(before, prior, wanted)` compares the dependency a
 * consumer now loads, `wanted`, with what one earlier copy of it, at path
 * `prior`, loaded. It returns `{ from }` to flag the copy, naming the version
 * the earlier copy loaded: `{ from: undefined }` still flags it, for a copy
 * with no recorded version. It returns `undefined` when nothing changed.
 *
 * @param {object} before The index before the refresh, with every field `judge` reads.
 * @param {object} after The index after the refresh.
 * @param {(before: object, prior: string, wanted: object) => ({ from: string | undefined } | undefined)} judge
 *   Flags a consumer's copy against one earlier copy of that consumer.
 * @returns {{ path: string, from: string | undefined, to: string | undefined }[]} One change per
 *   consumer and copy it flags, so a path can repeat.
 */
function consumerChanges(before, after, judge) {
  const prior = { ...before, byName: versionsByName(before) };
  const changes = [];
  for (const [consumer, afterEntry] of after.entries) {
    const priors = priorConsumers(prior, consumer, afterEntry);
    for (const name of new Set(declaredNames(afterEntry))) {
      const change = consumerChange(prior, after, { consumer, priors, name, judge });
      if (change !== undefined) changes.push(change);
    }
  }
  return changes;
}

/** Keeps the first change recorded for each path. */
function uniqueByPath(changes) {
  const byPath = new Map();
  for (const change of changes) if (!byPath.has(change.path)) byPath.set(change.path, change);
  return [...byPath.values()];
}

/**
 * Groups the non-root paths of a lockfile index by the package installed
 * there and by version, so an `npm:` alias joins the package it installs.
 * A link installs nothing itself: the folder it reaches is filed under its
 * own path, so the link is skipped.
 */
function versionsByName(index) {
  const byName = new Map();
  for (const [path, version] of index.versions) {
    const entry = index.entries.get(path);
    if (entry.link === true) continue;
    const name = installedPackage(path, entry);
    const versions = byName.get(name) ?? new Map();
    versions.set(version, [...(versions.get(version) ?? []), path]);
    byName.set(name, versions);
  }
  return byName;
}

/** Lists majors that appear at a path the package did not occupy before. */
function relocatedMajors(before, after) {
  const beforeByName = versionsByName(before);
  const changes = [];
  for (const [name, afterVersions] of versionsByName(after)) {
    const known = beforeByName.get(name);
    if (known === undefined) continue;
    const priors = [...known.keys()];
    for (const [to, paths] of afterVersions) {
      if (known.has(to)) continue;
      if (!priors.every((from) => crossesBreakingBoundary({ from, to }))) continue;
      changes.push(...paths.map((path) => ({ path, from: priors[0], to })));
    }
  }
  return changes;
}

/**
 * Lists every package whose installed version crossed a semver-breaking
 * boundary, across runtime and development entries alike.
 *
 * `npm update` stays inside the ranges parents declare, but some declared
 * ranges are open-ended — `sax: ">=0.6.0"` or `@types/deep-eql: "*"` — so a
 * "within range" refresh can still land a new major. The refresh workflow
 * withholds auto-merge whenever this list is non-empty. A version that does
 * not parse counts as breaking: an unknown jump is never treated as safe.
 *
 * Three shapes are caught. A path that holds the same package on both sides
 * and re-pins across a boundary is the plain case. A version that npm
 * installs at a new path — a hoisted copy kept while a nested one lands next
 * to it, or a hoisted copy moved under its parent — is caught by package: a
 * version the package never had before is listed when it is breaking
 * relative to every version the package had. The last shape is per
 * consumer: a dependant whose resolved copy of a package crosses a boundary
 * is listed even when that version already sat elsewhere in the tree,
 * because the dependant itself now loads a new major. A dependant npm moved
 * is compared through its earlier copies of the same package — under the
 * same folder name first, preferring the same version, then the same major
 * line — and only for a package it loaded on both sides; when those copies
 * loaded different majors, breaking from any one of them is enough, because
 * the lockfile cannot say which copy npm kept. The dependant's copy is found
 * the way node finds it — through every ancestor folder, so a nested
 * workspace reaches its parent's copies — and an npm `link` is followed to
 * the folder it points at, so a workspace or `file:` dependency is judged by
 * the version it actually installs. A copy is identified by the package
 * installed there: an `npm:` alias by the package it installs, a workspace
 * folder by its path, kept apart from every registry name even when a
 * root-level folder shares one. So a dependant that swaps a dependency for
 * an alias of the same package, or back, is compared across the swap,
 * unless it already loaded the new major under another name. A dependant
 * that swaps a workspace for a registry copy under the same name, or back,
 * is listed whatever the versions: a workspace's version is never a release
 * of the registry package. A brand-new package has nothing to break from
 * and is not listed; neither is a removal. Each path is listed once.
 */
export function findMajorBumps(beforeText, afterText) {
  const before = lockIndex(beforeText);
  const after = lockIndex(afterText);
  const repinned = diffVersions(before.versions, after.versions)
    .filter(({ path }) => samePackage(path, before.entries.get(path), after.entries.get(path)))
    .filter(crossesBreakingBoundary);
  const relocated = relocatedMajors(before, after);
  const consumer = consumerChanges(before, after, priorBreak);
  return uniqueByPath([...repinned, ...relocated, ...consumer]).sort((a, b) =>
    a.path.localeCompare(b.path),
  );
}

/**
 * Whether a lockfile path holds a copy `npm update` resolves: one inside
 * `node_modules` that is neither a link nor bundled, as a bundled copy ships
 * inside its parent's tarball.
 */
function isLockedCopy(path, entry) {
  return path.includes('node_modules/') && entry.link !== true && entry.inBundle !== true;
}

/**
 * Lists every installed copy a lockfile records: the folder name `npm update`
 * matches, the registry package installed there (an `npm:` alias installs a
 * package under another name) and its version. The root, workspace folders,
 * links, entries without a version and bundled copies are skipped: a bundled
 * copy ships inside its parent's tarball, so `npm update` never resolves it.
 * A copy whose version is not a string is refused, as `recordedVersion`
 * refuses it, rather than skipped: a held package must never drop out of the
 * checks unseen. So is a lockfile with no `packages` map, as
 * `comparedEntries` refuses it.
 *
 * @param {string} lockText The raw lockfile.
 * @returns {{ name: string, release: string, pkg: string }[]} One item per locked copy, `release` as `pkg@version`.
 */
function lockedCopies(lockText) {
  return comparedEntries(lockText)
    .filter(([path, entry]) => isLockedCopy(path, entry))
    .filter(([path, entry]) => recordedVersion(entry, path) !== undefined)
    .map(([path, entry]) => {
      const name = packageNameFromPath(path);
      const pkg = typeof entry.name === 'string' ? entry.name : name;
      return { name, release: `${pkg}@${entry.version}`, pkg };
    });
}

/**
 * Splits the packages of the current lockfile into those `npm update` may
 * regenerate under the release-age window and those it must hold.
 *
 * The aged lockfile is main as it stood before the window. A package any copy
 * of which is locked at a release the aged lockfile never locked, at any path,
 * reached the lockfile inside the window: updating it under
 * `--min-release-age` would move it back to an older release, so it is held
 * where it is. A release is the installed package and version, so an alias is
 * judged, and exempted, by the package it installs, as npm applies the
 * window, and named by its folder, as `npm update` matches it. Exempt
 * packages are never held. Both lists are sorted, each name once.
 *
 * @param {string} agedText The lockfile from before the window.
 * @param {string} currentText The lockfile being refreshed.
 * @param {readonly string[]} exempt Names the window never applies to.
 * @returns {{ update: string[], held: string[] }} The packages to regenerate and those to hold.
 * @throws {Error} When either lockfile records no packages map, as `comparedEntries` refuses it.
 */
export function planPinRefresh(agedText, currentText, exempt) {
  const aged = new Set(lockedCopies(agedText).map(({ release }) => release));
  const names = new Set();
  const held = new Set();
  for (const { name, release, pkg } of lockedCopies(currentText)) {
    names.add(name);
    if (!exempt.includes(pkg) && !aged.has(release)) held.add(name);
  }
  return { update: [...names].filter((name) => !held.has(name)).sort(), held: [...held].sort() };
}

/**
 * Lists the registry packages that held folder names install, as
 * `planPinRefresh` holds them: an `npm:` alias stands for the package it
 * installs.
 *
 * @param {string} lockText The lockfile the names were held in.
 * @param {readonly string[]} held The held folder names.
 * @returns {Set<string>} The held packages.
 */
function heldPackages(lockText, held) {
  const names = new Set(held);
  return new Set(lockedCopies(lockText).filter(({ name }) => names.has(name)).map(({ pkg }) => pkg));
}

/** Keys one release of a package: JSON keeps a missing version apart from every string. */
function releaseKey(pkg, version) {
  return JSON.stringify([pkg, version]);
}

/** Indexes a regeneration so that each consumer can be matched to its earlier copies. */
function copyIndex(before, after) {
  return { before: { ...before, byName: versionsByName(before) }, after, left: versionsByName(after) };
}

/**
 * Keys the release line a copy is matched on: its breaking line or, for a
 * version that is not valid SemVer, the version itself, so two such copies
 * share a line only when their versions are equal. A copy with no recorded
 * version has no line.
 */
function copyLine(version) {
  if (version === undefined) return undefined;
  return SEMVER_PARTS.test(version) ? breakingKey(version) : `=${version}`;
}

/** Keeps the earlier copies of package `name` on release lines that no copy of it holds any more. */
function copiesOnEmptiedLines(index, name, copies) {
  const remaining = new Set([...(index.left.get(name)?.keys() ?? [])].map(copyLine));
  return copies.filter((path) => {
    const line = copyLine(index.before.versions.get(path));
    return line !== undefined && !remaining.has(line);
  });
}

/**
 * Picks the earlier copies of package `name` that a copy at `version` may
 * have been: those at that version, as npm hoists a copy unchanged, else
 * those on its release line, else those on lines no copy holds any more.
 */
function closestEarlierCopies(index, name, version) {
  const versions = index.before.byName.get(name);
  const same = versions?.get(version);
  if (same !== undefined) return same;
  const copies = [...(versions?.values() ?? [])].flat();
  const line = copyLine(version);
  const onLine = copies.filter((path) => copyLine(index.before.versions.get(path)) === line);
  return onLine.length > 0 ? onLine : copiesOnEmptiedLines(index, name, copies);
}

/**
 * Lists the earlier copies a consumer stands for when what it loads of a held
 * package is judged. The root and the workspaces are matched by path, as
 * their versions are the project's own. Any other consumer is its path's
 * earlier copy when that held the same package on the same release line,
 * else the earlier copies `closestEarlierCopies` picks. The lockfiles cannot
 * tell which copy npm moved, so any such copy matches, which keeps a hoisted
 * copy from looking new. A copy on another line that some copy still holds
 * never matches, so a new major beside an old one newly loads what it loads,
 * which is the side that reports. A consumer with no recorded version has no
 * earlier copy, so the check fails closed.
 */
function movedFrom(index, consumer) {
  const { before, after } = index;
  const entry = after.entries.get(consumer);
  const same = samePackage(consumer, before.entries.get(consumer), entry);
  if (isWorkspacePath(consumer)) return same ? [consumer] : [];
  const version = after.versions.get(consumer);
  const line = copyLine(version);
  if (line === undefined) return [];
  if (same && copyLine(before.versions.get(consumer)) === line) return [consumer];
  return closestEarlierCopies(index, installedPackage(consumer, entry), version);
}

/**
 * Lists the releases of `wanted.pkg` that one earlier copy of a consumer
 * loaded: through `wanted.name` when that dependency loaded the package, as
 * `priorLowering` binds it, so another name rising past a release that only
 * a dropped `npm:` alias loaded does not keep that release; else through any
 * dependency that did, because an `npm:` alias loads a package under another
 * name, so a consumer can swap one for the other and still load it.
 */
function loadedVersions(before, prior, wanted) {
  const declared = declaredNames(before.entries.get(prior));
  const loaded = (names) =>
    names.map((name) => resolvedCopy(before, prior, name)).filter((copy) => copy?.pkg === wanted.pkg);
  const named = declared.includes(wanted.name) ? loaded([wanted.name]) : [];
  return (named.length > 0 ? named : loaded(declared)).map((copy) => copy.version);
}

/** Lists the copies of held packages a consumer loads, each with the dependency name it loads it under. */
function heldLoads(after, consumer, held) {
  return [...new Set(declaredNames(after.entries.get(consumer)))]
    .map((name) => ({ name, now: resolvedCopy(after, consumer, name) }))
    .filter(({ now }) => now !== undefined && held.has(now.pkg));
}

/**
 * Files one held copy a consumer loads, `load.now` under `load.name`, into
 * `found`: into `found.fresh` when none of the consumer's earlier copies,
 * `load.priors`, loaded that package or one loaded a higher release, as the
 * comparison of dependants present before may have matched the consumer
 * with other copies; and each release one of them loaded that the consumer
 * still loads or moved up from into `found.kept`.
 */
function fileHeldLoad(before, load, found) {
  const { name, now, priors } = load;
  const was = priors.flatMap((prior) => loadedVersions(before, prior, { name, pkg: now.pkg }));
  if (was.length === 0 || was.some((from) => movesBack(from, now.version))) found.fresh.push(now);
  for (const from of was) if (!movesBack(from, now.version)) found.kept.add(releaseKey(now.pkg, from));
}

/**
 * Sorts what dependants load of the held packages into `fresh`, the copies
 * they load of a package no earlier copy of them loaded, or below a release
 * one loaded, each with its version and the package installed there, and
 * `kept`, the releases an earlier copy loaded that they still load or moved
 * up from, as `releaseKey` keys them.
 */
function heldEdges(index, held) {
  const found = { fresh: [], kept: new Set() };
  for (const consumer of index.after.entries.keys()) {
    const loads = heldLoads(index.after, consumer, held);
    if (loads.length === 0) continue;
    const priors = movedFrom(index, consumer);
    for (const load of loads) fileHeldLoad(index.before, { ...load, priors }, found);
  }
  return found;
}

/**
 * Maps each held package to the releases its copies hold in one lockfile.
 * Only a copy `lockedCopies` lists holds a release, as the plan holds it, so
 * a bundled copy and a copy with no recorded version hold none.
 */
function heldReleases(index, held) {
  const releases = new Map();
  for (const [path, version] of index.versions) {
    const entry = index.entries.get(path);
    if (version === undefined || !isLockedCopy(path, entry)) continue;
    const pkg = installedPackage(path, entry);
    if (held.has(pkg)) releases.set(pkg, (releases.get(pkg) ?? new Set()).add(version));
  }
  return releases;
}

/**
 * Lists the releases that copies of a held package held before the
 * regeneration and no copy holds after, as `heldReleases` counts them.
 */
function lostReleases(index, held) {
  const left = heldReleases(index.after, held);
  return [...heldReleases(index.before, held)].flatMap(([pkg, versions]) =>
    [...versions].filter((version) => left.get(pkg)?.has(version) !== true).map((version) => ({ pkg, version })),
  );
}

/**
 * Picks the highest of `versions`, if any. A version that does not parse
 * may be any release, so it outranks every version that parses, and the
 * first listed of several that do not wins.
 */
function highestRelease(versions) {
  let top;
  for (const version of versions) {
    if (top === undefined || (SEMVER_PARTS.test(top) && movesBack(version, top))) top = version;
  }
  return top;
}

/** Groups by package the `lost` releases that no dependant kept, as `heldEdges` keys them. */
function abandonedReleases(lost, kept) {
  const abandoned = new Map();
  for (const { pkg, version } of lost) {
    if (!kept.has(releaseKey(pkg, version))) abandoned.set(pkg, [...(abandoned.get(pkg) ?? []), version]);
  }
  return abandoned;
}

/**
 * Lists each `fresh` copy, as `heldEdges` sorts them, that sits below a
 * release of its package the regeneration abandoned, on any release line,
 * as moved back from the highest such release. A release is abandoned when
 * `lostReleases` lists it and no dependant that loaded it now loads it or a
 * higher release. A bundled copy holds no release, so it may sit at one
 * abandoned release and still below another.
 */
function supplantingCopies(before, after, held) {
  const index = copyIndex(before, after);
  const lost = lostReleases(index, held);
  if (lost.length === 0) return [];
  const { fresh, kept } = heldEdges(index, held);
  const abandoned = abandonedReleases(lost, kept);
  return fresh.flatMap(({ path, version: to, pkg }) => {
    const from = highestRelease((abandoned.get(pkg) ?? []).filter((version) => movesBack(version, to)));
    return from === undefined ? [] : [{ path, from, to }];
  });
}

/**
 * Lists the held pins a regeneration moved back: each copy of a held package
 * that a dependant present before now loads at a lower release than an
 * earlier copy of that dependant loaded, and each copy a dependant newly
 * loads below a release of that package the regeneration abandoned.
 *
 * `npm update <name>` re-resolves what the named package loads, so a
 * parent's new release can pin a held package, which no command named,
 * below the release it is held at: in place, or as an older copy nested
 * under the parent. Dependants are compared as `findMajorBumps` compares
 * them, folder first, then the closest version. So a copy npm hoists into a
 * folder another release line of it left is compared with the folder's
 * earlier occupant, since the two lockfiles cannot tell such a hoist from a
 * dependant that swapped one for the other, and one earlier copy the new
 * copy sits below is enough: the check fails closed. A held folder stands
 * for the package its copies install, so an `npm:` alias cannot hide a held
 * package a dependant now loads lower under another name. A dependant that
 * swaps a held package for a workspace under the same name is listed
 * whatever the versions, since a workspace's version is never a release of
 * the registry package.
 *
 * A parent's new release can also drop the held package for a new package
 * that pins it lower, which no dependant present before loads. So a release
 * no copy holds any more, and that no dependant which loaded it now loads or
 * moved up from, is abandoned, and a copy a dependant newly loads is listed
 * when it sits below an abandoned release of that package, on any
 * release line. A bundled copy, which ships inside its parent's tarball and
 * which the plan never holds, holds no release; what a dependant loads from
 * one still counts. A dependant newly loads a copy when none of its earlier
 * copies loaded that package: its path's earlier copy when that held the
 * same package on the same release line, else the copies of its package
 * under any name at its version, else on its release line, else on lines
 * the regeneration emptied. These are not always the copies it is
 * compared with above, so a copy it loads below a release one of them
 * loaded is listed the same way, even when that one was another
 * dependant's `npm:` alias: the check fails closed. The root and the
 * workspaces are matched by path; otherwise a version that does not parse
 * shares a line only with the same version, and a copy with no recorded
 * version matches none. A workspace holds no release of the registry
 * package, so one a dependant loads in a held package's place is never
 * compared with the abandoned releases. While no release of a held
 * package is abandoned, nothing is listed this way, so an older copy that
 * a new package nests, or that a dependant npm moved loads, beside a held
 * copy that stays or rises is listed only when the comparison above lists
 * it. A version that does not parse counts as lower, and as the highest
 * when it is abandoned. Each path is listed once, sorted.
 *
 * @param {string} beforeText The lockfile before the regeneration.
 * @param {string} afterText The regenerated lockfile.
 * @param {readonly string[]} held The folder names held inside the release-age window.
 * @returns {{ path: string, from: string | undefined, to: string | undefined }[]} One change per lowered copy.
 */
export function findLoweredPins(beforeText, afterText, held) {
  const before = { ...lockIndex(beforeText), held: heldPackages(beforeText, held) };
  const after = lockIndex(afterText);
  const moved = consumerChanges(before, after, priorLowering);
  const supplanted = supplantingCopies(before, after, before.held);
  return uniqueByPath([...moved, ...supplanted]).sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Lists the entries of the regenerated lockfile that hold a new copy: at a
 * path that held none, another package or another version, or the same
 * version declaring other ranges, as `declaresOtherwise` judges, which a
 * bundled copy patched in a new release of the copy that ships it does.
 */
function changedEntries(before, after) {
  return [...after.entries].filter(([path, entry]) => {
    const earlier = before.entries.get(path);
    return (
      !samePackage(path, earlier, entry) ||
      before.versions.get(path) !== after.versions.get(path) ||
      declaresOtherwise(earlier, entry)
    );
  });
}

/** The ranges an entry declares for `name`, one per dependency field, as one key. */
function declaredRanges(entry, name) {
  return JSON.stringify(
    DEPENDENCY_FIELDS.map((field) => (isRecord(entry[field]) && Object.hasOwn(entry[field], name) ? entry[field][name] : null)),
  );
}

/** Whether two entries declare other ranges for some dependency either declares, in any dependency field. */
function declaresOtherwise(earlier, later) {
  const names = new Set([...declaredNames(earlier), ...declaredNames(later)]);
  return [...names].some((name) => declaredRanges(earlier, name) !== declaredRanges(later, name));
}

/**
 * Whether a changed entry asks anew for `name`, one of its dependencies: it
 * has no earlier copy, or one earlier copy declared other ranges for it, in
 * any dependency field, under either way `findLoweredPins` matches a
 * dependant with its earlier copies: those `priorConsumers` picks or those
 * `movedFrom` picks. `findLoweredPins` flags a copy that one earlier copy
 * loaded higher, so one that asked otherwise is enough, and every
 * dependency it reads as new is one the hold-back follows.
 */
function asksAnew(index, [path, entry], name) {
  const ranges = declaredRanges(entry, name);
  const differs = (priors) =>
    priors.length === 0 || priors.some((prior) => declaredRanges(index.before.entries.get(prior), name) !== ranges);
  return differs(priorConsumers(index.before, path, entry)) || differs(movedFrom(index, path));
}

/**
 * Names the copy at `path` by its folder, as `npm update` matches it and as
 * dependants declare it. The root and a workspace name none: a workspace
 * folder is never a registry package, even one that shares its name.
 */
function folderName(path) {
  return isWorkspacePath(path) ? [] : [packageNameFromPath(path)];
}

/**
 * Finds the copy that ships the copy at `path` in its bundle: the nearest
 * enclosing copy not itself bundled, as a bundled copy ships in its
 * tarball, so only a new release of it moves one. Lists none for a copy not
 * bundled, or one the root or a workspace ships, as `npm update` never
 * moves those.
 */
function bundlingOwner(entries, path) {
  if (entries.get(path)?.inBundle !== true) return [];
  const owner = lookupChain(path)
    .slice(1)
    .find((base) => entries.has(base) && entries.get(base)?.inBundle !== true);
  return owner === undefined || isWorkspacePath(owner) ? [] : [owner];
}

/**
 * Lists the copies a changed copy at `path`, or one the regeneration
 * removed, holds back when it pulls a held one: itself, unless a registry
 * copy ships it in its bundle in each lockfile that records it, as only a
 * new release of that copy moves it then, and the copy that ships it,
 * before or after the regeneration, as `shippersOf` finds it. The root and
 * a workspace hold back none of their own, as `npm update` never moves
 * them, but npm installs what they bundle as it installs any dependency.
 */
function pullerPaths(scope, path) {
  const shipped = [scope.after.entries, scope.before.entries].every(
    (entries) => !entries.has(path) || bundlingOwner(entries, path).length > 0,
  );
  return [...(isWorkspacePath(path) || shipped ? [] : [path]), ...shippersOf(scope, path)];
}

/** Names the folders of the links that load the copy at `path`, the reverse of `followLink`, as dependants that load a workspace declare it. */
function linkFolders(entries, path) {
  return [...entries]
    .filter(([linkPath, entry]) => entry.link === true && followLink(entries, linkPath) === path)
    .flatMap(([linkPath]) => folderName(linkPath));
}

/** Lists each of `priors` that declared `name` with that name: the edge through which it loaded a copy. */
function declaringEdges(before, priors, name) {
  return priors
    .filter((prior) => declaredNames(before.entries.get(prior)).includes(name))
    .map((prior) => [prior, name]);
}

/** Lists the copies of `name` loaded before by those of a consumer's earlier copies, `earlier`, that declared it. */
function loadedBefore(before, earlier, name) {
  return declaringEdges(before, earlier, name).map(([prior]) => resolvedCopy(before, prior, name));
}

/** Lists the earlier copies of an entry, as `findLoweredPins` matches a dependant with them: those `priorConsumers` picks and those `movedFrom` picks. */
function earlierCopies(index, [path, entry]) {
  return [...priorConsumers(index.before, path, entry), ...movedFrom(index, path)];
}

/** Lists the paths of the copies found, skipping a dependency that found none. */
function copyPaths(copies) {
  return copies.flatMap((copy) => (copy === undefined ? [] : [copy.path]));
}

/**
 * Names the dependencies some earlier copy of an entry, one of `earlier`,
 * declared that the entry, declaring `names`, no longer declares.
 */
function droppedNames(before, earlier, names) {
  const declared = new Set(earlier.flatMap((prior) => declaredNames(before.entries.get(prior))));
  return [...declared].filter((name) => !names.includes(name));
}

/**
 * Whether a copy of the release that the edge's copy held before, asking
 * as it did, still loads the copy at `path` through the edge's name: one
 * npm moved, or another copy of that release. That release still holds
 * the copy, so letting go of it there frees nothing.
 */
function stillLoaded(scope, [from, name], path) {
  const earlier = scope.before.entries.get(from);
  const release = releaseKey(installedPackage(from, earlier), scope.before.versions.get(from));
  return (scope.loaders.get(path) ?? []).some(
    ({ consumer: [at, entry], name: through }) =>
      through === name &&
      releaseKey(installedPackage(at, entry), scope.after.versions.get(at)) === release &&
      declaredRanges(entry, name) === declaredRanges(earlier, name),
  );
}

/** Lists the edges through which the copy at `path` loaded its dependencies before. */
function ownEdges(before, path) {
  return declaredNames(before.entries.get(path)).map((name) => [path, name]);
}

/**
 * Lists the copies let go of through `edges`, each a path and a dependency
 * name it declared: the copy each loaded through it before, unless its
 * release still loads that copy so, as `stillLoaded` judges, and, for each
 * such copy whose path no longer holds its package, the copies it let go
 * of in turn: a copy pruned from the tree lets go of all it loaded. A path
 * that still holds its package lets go of nothing more: it loads what it
 * did, or is a changed entry judged on its own.
 */
function releasedCopies(scope, edges) {
  const released = new Set();
  const pending = [...edges];
  while (pending.length > 0) {
    const edge = pending.pop();
    const copy = resolvedCopy(scope.before, edge[0], edge[1]);
    if (copy === undefined || released.has(copy.path) || stillLoaded(scope, edge, copy.path)) continue;
    released.add(copy.path);
    const entry = scope.before.entries.get(copy.path);
    if (entry === undefined || samePackage(copy.path, entry, scope.after.entries.get(copy.path))) continue;
    pending.push(...ownEdges(scope.before, copy.path));
  }
  return [...released];
}

/**
 * Lists the copies a changed entry pulls: for each dependency it asks anew
 * for, as `asksAnew` judges it, the copy it loads now; and the copies let
 * go of, as `releasedCopies` finds them, through each such dependency and
 * each one no longer declared, by its earlier copies, as `earlierCopies`
 * picks them, that the regeneration removed or replaced, as `replaced`
 * judges. A copy that let go of another may have freed its place for a
 * lower one, so the copy it loaded counts too. An earlier copy that is
 * still there as it was let go of nothing: it loads what it did.
 */
function pulledCopies(scope, change) {
  const priors = earlierCopies(scope, change).filter((prior) => replaced(scope, prior));
  const names = declaredNames(change[1]);
  const asked = names.filter((name) => asksAnew(scope, change, name));
  const edges = [...asked, ...droppedNames(scope.before, priors, names)].flatMap((name) =>
    declaringEdges(scope.before, priors, name),
  );
  const loaded = asked.map((name) => resolvedCopy(scope.after, change[0], name));
  return [...copyPaths(loaded), ...releasedCopies(scope, edges)];
}

/** Maps each copy of a lockfile to the entries that load it, each with the dependency name it loads it under. */
function loadersByCopy(index) {
  const loaders = new Map();
  for (const consumer of index.entries) {
    for (const name of new Set(declaredNames(consumer[1]))) {
      const path = resolvedCopy(index, consumer[0], name)?.path;
      if (path === undefined) continue;
      if (!loaders.has(path)) loaders.set(path, []);
      loaders.get(path).push({ consumer, name });
    }
  }
  return loaders;
}

/**
 * Lists the copies a loader of a held copy now finds on its lookup chain
 * for the name it loads it under, past the held copy, which it loads, up
 * to the place of `earlier`, the copy an earlier copy of it loaded, and
 * `earlier` itself, whether still there or pruned: each one between hides
 * that place from it. A loader out of reach of that place lists none, as
 * nothing done there could move it.
 */
function reachedCopies(entries, { consumer, name }, earlier) {
  const chain = candidatePaths(consumer[0], name);
  const end = chain.findIndex((path) => (followLink(entries, path) ?? path) === earlier);
  if (end < 0) return [];
  const hiding = chain
    .slice(0, end)
    .filter((path) => entries.has(path))
    .map((path) => followLink(entries, path) ?? path)
    .slice(1);
  return [...hiding, earlier];
}

/** Whether the regeneration removed the copy at `path` or put a new copy there. */
function replaced(scope, path) {
  return !scope.after.entries.has(path) || scope.renewed.has(path);
}

/**
 * Lists the copies a held copy displaced: for each entry that loads it, the
 * copies its earlier copies, as `earlierCopies` picks them, loaded under the
 * same name at another path within its reach, and each copy that now hides
 * one of those from it, as `reachedCopies` finds them, that the
 * regeneration removed or replaced. Whatever did so moved the entry onto
 * the held copy. A path that holds the copy it held before displaced
 * nothing: an entry that left it did so on its own.
 */
function displacedCopies(scope, held) {
  return (scope.loaders.get(held) ?? []).flatMap((loader) =>
    loadedBefore(scope.before, earlierCopies(scope, loader.consumer), loader.name)
      .filter((copy) => copy !== undefined && copy.path !== held)
      .flatMap((copy) => reachedCopies(scope.after.entries, loader, copy.path))
      .filter((path) => replaced(scope, path)),
  );
}

/**
 * Lists the copies that ship the copy at `path` in their bundle, before
 * or after the regeneration, as `bundlingOwner` finds them.
 */
function shippersOf(scope, path) {
  return [...bundlingOwner(scope.after.entries, path), ...bundlingOwner(scope.before.entries, path)];
}

/**
 * Adds `paths` to the held copies of `state`, and each with the copies it
 * displaced, as `displacedCopies` finds them, to those a puller may pull.
 * A bundled copy changes only with a new release of the copy that ships
 * it, so the copy that ships one it displaced is held too.
 */
function hold(state, paths, scope) {
  for (const path of paths) {
    if (state.held.has(path)) continue;
    state.held.add(path);
    state.pulled.add(path);
    const displaced = displacedCopies(scope, path);
    for (const copy of displaced) state.pulled.add(copy);
    hold(state, displaced.flatMap((copy) => shippersOf(scope, copy)), scope);
  }
}

/**
 * Holds `seed`, then the copies `pullerPaths` gives each puller, as
 * `pullersOf` finds them, that pulls a held copy or one a held copy
 * displaced, until none is added.
 */
function closeOverPullers(seed, index) {
  const changed = changedEntries(index.before, index.after);
  const scope = { ...index, loaders: loadersByCopy(index.after), renewed: new Set(changed.map(([path]) => path)) };
  const pullers = pullersOf(scope, changed);
  const state = { held: new Set(), pulled: new Set() };
  hold(state, seed, scope);
  let grown = true;
  while (grown) {
    grown = false;
    for (const { holds, pulls } of pullers) {
      if (holds.every((path) => state.held.has(path)) || !pulls.some((path) => state.pulled.has(path))) continue;
      hold(state, holds, scope);
      grown = true;
    }
  }
  return state.held;
}

/**
 * Lists the pullers of a regeneration, each with the copies it holds back,
 * as `pullerPaths` gives them, and those it pulls: each changed entry, as
 * `changedEntries` finds it, pulling what `pulledCopies` finds; and each
 * superseded copy, as `supersededCopies` finds it, pulling itself and what
 * it let go of, as `releasedCopies` finds it.
 */
function pullersOf(scope, changed) {
  const superseded = supersededCopies(scope, changed);
  return [
    ...changed.map((change) => ({ holds: pullerPaths(scope, change[0]), pulls: pulledCopies(scope, change) })),
    ...superseded.map((path) => ({
      holds: pullerPaths(scope, path),
      pulls: [path, ...releasedCopies(scope, ownEdges(scope.before, path))],
    })),
  ];
}

/**
 * Lists the copies the regeneration removed, or put another package in
 * place of, that a loader still asks for as before, as `stillAsks` judges,
 * and that no changed entry stands for, as `earlierCopies` matches them: a
 * new release of the copy, which npm deduped the loader onto, or of the
 * copy that shipped it in its bundle superseded it, and nothing else
 * accounts for what it let go of.
 */
function supersededCopies(scope, changed) {
  const accounted = new Set(changed.flatMap((change) => earlierCopies(scope, change)));
  return [...loadersByCopy(scope.before)].flatMap(([path, loading]) => {
    const entry = scope.before.entries.get(path);
    const gone = entry !== undefined && !samePackage(path, entry, scope.after.entries.get(path));
    return gone && !accounted.has(path) && loading.some((loader) => stillAsks(scope, loader, path)) ? [path] : [];
  });
}

/**
 * Whether a loader of the copy at `path` before still holds its package at
 * its path, asks for that copy's name as it did, and loads another release
 * through it now, or none: npm did not move the copy, as it would a copy it
 * hoists or nests unchanged, and the loader did not let go of it.
 */
function stillAsks(scope, { consumer: [at, entry], name }, path) {
  const later = scope.after.entries.get(at);
  if (!samePackage(at, entry, later) || declaredRanges(entry, name) !== declaredRanges(later, name)) return false;
  const now = resolvedCopy(scope.after, at, name);
  const release = releaseKey(installedPackage(path, scope.before.entries.get(path)), scope.before.versions.get(path));
  return now === undefined || releaseKey(now.pkg, now.version) !== release;
}

/**
 * Lists the packages an update named whose regeneration pulled a lowered
 * pin. Each pin is held, with the copy that ships it in its bundle, before
 * or after the regeneration; then each changed copy, as `changedEntries`
 * finds it, that asks anew for a dependency, as `asksAnew` judges it, and
 * loads a held copy through it, or one a held copy displaced, as
 * `displacedCopies` finds it, or had an earlier copy, since removed or
 * replaced, that loaded one through it, or that no longer declares a
 * dependency through which such an earlier copy loaded one, directly or
 * through copies pruned since, is held, with the copy that ships it, and so
 * on; and so is each copy the regeneration removed while a dependant still
 * asks for it as before and loads another release now, as
 * `supersededCopies` finds it, that is held or let go of one. Copies
 * are named by folder, as `npm update` matches them and as dependants
 * declare them, so an `npm:` alias is held back by its folder, and a pin
 * moved back to a workspace by the folders of the links that load it.
 *
 * `npm update` re-resolves what a named package loads, so a named package
 * that pulls the lowered pin only through another changed package is held
 * back with it, and so is one that let go of the copy a lower one took the
 * place of, whether it asks anew for it or no longer declares it, or let go
 * of a copy pruned since that loaded it, as a pruned copy lets go of all it
 * loaded, and so is one npm removed, moving its dependant onto another
 * release. So is one that let go of the copy that a dependant of a held
 * copy loaded under the same name before, or pulls a new copy into its
 * place or between it and the held copy on the dependant's lookup chain,
 * where the new copy hides it: either moved that dependant onto the held
 * copy. A copy out of the dependant's reach now could not move it. So is
 * the copy that ships such a copy in its bundle, as only its new release
 * changes it, even at the same version, when it declares other ranges: a
 * copy a registry copy ships in each lockfile that records it holds back
 * nothing of its own, but npm installs what the root or a workspace
 * bundles as any other dependency. A place that still holds the copy it held
 * before was left, not taken, and a copy npm moved, which a copy of the
 * release that loaded it still loads as it did, was not let go of. A
 * package whose new release still asks
 * for it as before did not pull it, and neither did one that loads it
 * unchanged, nor one that asks anew for a dependency it loads from another
 * copy before and after. The root and workspace folders name no package,
 * even one that shares a folder's name: `npm update` never moves them, so
 * one that pulls a pin, or ships a copy that does, holds back nothing of
 * its own. Sorted.
 *
 * @param {string} beforeText The lockfile before the regeneration.
 * @param {string} afterText The regenerated lockfile.
 * @param {{ update: readonly string[], lowered: readonly { path: string }[] }} request The names the update named and the pins it moved back.
 * @returns {string[]} The named packages to leave out of a retry.
 */
export function holdBackFor(beforeText, afterText, request) {
  const before = lockIndex(beforeText);
  const after = lockIndex(afterText);
  const held = closeOverPullers(
    request.lowered.flatMap(({ path }) => [path, ...shippersOf({ before, after }, path)]),
    copyIndex(before, after),
  );
  const names = new Set([
    ...request.lowered.flatMap(({ path }) => linkFolders(after.entries, path)),
    ...[...held].flatMap((path) => folderName(path)),
  ]);
  return request.update.filter((name) => names.has(name)).sort();
}

/**
 * Renders held pins a regeneration moved back on one line: the package, the
 * move and the folder of each, `; `-separated.
 *
 * @param {readonly { path: string, from: string | undefined, to: string | undefined }[]} lowered The pins moved back.
 * @returns {string} The rendered pins.
 */
export function formatLoweredPins(lowered) {
  return lowered
    .map(({ path, from, to }) => `${packageNameFromPath(path)} ${from ?? 'unversioned'} → ${to ?? 'unversioned'} at ${path}`)
    .join('; ');
}

/** Describes one pin movement in a form a reviewer can scan without the diff. */
function describeChange(change) {
  const name = packageNameFromPath(change.path);
  if (change.from === undefined) return `- \`${name}\` added at ${change.to}`;
  if (change.to === undefined) return `- \`${name}\` removed (was ${change.from})`;
  return `- \`${name}\` ${change.from} → ${change.to}`;
}

/** Renders one titled section, or nothing at all when that kind did not move. */
function changeSection(heading, changes) {
  if (changes.length === 0) return [];
  return [`## ${heading} (${changes.length})`, '', ...changes.map(describeChange), ''];
}

/** Why the chosen commit type is the correct one, stated for the reviewer. */
const RELEASE_RATIONALE = {
  overrides: [
    '`overrides` in `package.json` changed. They pin the transitive versions',
    'installed into the published Docker image, and',
    'scripts/release-signal-logic.mjs counts them as shipped, so this opens as',
    '`fix(deps)` and release-please cuts a release for it.',
  ].join('\n'),
  fix: [
    'A runtime pin moved. Runtime dependencies are installed into the',
    'published Docker image, so this opens as `fix(deps)` and release-please',
    'cuts a release for it — a transitive bump reaches users exactly the way',
    'a direct one does.',
  ].join('\n'),
  chore: [
    'Only development pins moved. Nothing here reaches the published Docker image,',
    'so this opens as `chore(deps)` and cuts no release.',
  ].join('\n'),
  withdrawn: [
    'Only `allowScripts` approvals were withdrawn. `allowScripts` is not a shipped',
    'manifest field, so this opens as `chore(deps)` and cuts no release.',
  ].join('\n'),
};

/**
 * Warns the reviewer that the refresh crossed a breaking boundary and why the
 * workflow left it unarmed. Renders nothing when no major moved.
 */
function majorSection(majorBumps) {
  if (majorBumps === undefined || majorBumps.length === 0) return [];
  return [
    `## Major-version jumps (${majorBumps.length})`,
    '',
    ...majorBumps.map(describeChange),
    '',
    'An open-ended range let these cross a semver-breaking boundary. Auto-merge',
    'is withheld and the PR is labelled `needs-manual-review`: a maintainer',
    'must confirm each jump before it merges.',
    '',
  ];
}

/** Where the override rules, kinds and rejection reasons are explained. */
const OVERRIDE_ADR = 'docs/decisions/ADR-0003-automated-override-floors.md';

/** Where the rule for which advisory fails a pull request is explained. */
const AUDIT_GATE_ADR = 'docs/decisions/ADR-0006-block-only-added-advisories.md';

/** Titles name at most this many advisories; more are counted instead. */
const MAX_TITLED_ADVISORIES = 3;

/**
 * Lists every advisory a set of floors clears, once each, in order.
 *
 * @param {ReadonlyArray<{ ghsas: string[] }>} floors The applied floors.
 * @returns {string[]} The sorted, de-duplicated GHSA IDs.
 */
function floorAdvisories(floors) {
  return [...new Set(floors.flatMap((floor) => floor.ghsas))].sort();
}

/**
 * Names the override edits a refresh made, for its commit and PR title.
 *
 * @param {ReadonlyArray<{ ghsas: string[] }>} floors The applied floors.
 * @param {readonly string[]} pruned The overrides removed as redundant.
 * @returns {string} A `fix(deps):` title.
 */
function overrideTitle(floors, pruned) {
  const advisories = floorAdvisories(floors);
  const named = advisories.length > MAX_TITLED_ADVISORIES ? `${advisories.length} advisories` : advisories.join(', ');
  const parts = [];
  if (floors.length > 0) parts.push(`raise override floors for ${named}`);
  if (pruned.length > 0) parts.push(`drop ${pruned.length} redundant override${pruned.length === 1 ? '' : 's'}`);
  return `fix(deps): ${parts.join(' and ')}`;
}

/**
 * Folds the `overrides` edits of a refresh into its summary.
 *
 * Any `overrides` change is shipped (scripts/release-signal-logic.mjs counts
 * the field), so it forces `fix(deps)` even when no locked version moved — a
 * prune changes package.json alone. Rejections never change a file; they are
 * carried only so the body can report them.
 *
 * @param {object} summary What summarizeRefresh reported.
 * @param {{ floors?: object[], rejections?: object[], pruned?: string[] }} overrides The floor plan and prune result.
 * @returns {object} The summary, with the override lists and `overridesChanged`.
 */
export function applyOverrideChanges(summary, overrides) {
  const floors = overrides.floors ?? [];
  const pruned = overrides.pruned ?? [];
  const merged = { ...summary, floors, rejections: overrides.rejections ?? [], pruned, overridesChanged: false };
  if (floors.length + pruned.length === 0) return merged;
  const title = overrideTitle(floors, pruned);
  return { ...merged, commitType: 'fix', title, hasChanges: true, overridesChanged: true };
}

/**
 * Folds the `allowScripts` approvals a refresh withdrew into its summary.
 *
 * Withdrawing an approval ships nothing, so it never changes the commit type.
 * It only names the refresh when nothing else moved, because a refresh whose
 * sole edit is a withdrawn pin would otherwise read as "refresh 0 runtime and
 * 0 dev lockfile pins".
 *
 * @template {{ hasChanges: boolean }} T
 * @param {T} summary What summarizeRefresh and applyOverrideChanges reported.
 * @param {readonly string[]} withdrawn The `<name>@<version>` pins that were removed.
 * @returns {T & { withdrawnPins: string[] }} The summary, with the withdrawn pins listed.
 */
export function applyWithdrawnPins(summary, withdrawn) {
  const withdrawnPins = [...withdrawn];
  if (withdrawnPins.length === 0 || summary.hasChanges) return { ...summary, withdrawnPins };
  const plural = withdrawnPins.length === 1 ? '' : 's';
  const title = `chore(deps): withdraw ${withdrawnPins.length} orphaned allowScripts approval${plural}`;
  return { ...summary, withdrawnPins, commitType: 'chore', title, hasChanges: true };
}

/**
 * Lists each applied floor and says when one keeps the refresh from merging
 * itself. The verdict comes from the planner's own rule, so the body can never
 * disagree with the label the workflow applies. Renders nothing when no floor
 * was applied.
 *
 * @param {ReadonlyArray<{ package: string, floor: string, from: string | null, kind: string, ghsas: string[] }> | undefined} floors The applied floors.
 * @returns {string[]} The section lines.
 */
function floorSection(floors) {
  if (floors === undefined || floors.length === 0) return [];
  const line = (f) => `- \`${f.package}\` ${f.floor} (${f.kind}; was ${f.from ?? 'none'}) for ${f.ghsas.join(', ')}`;
  const held = needsReview(floors);
  return [
    `## Override floors (${floors.length})`,
    '',
    ...floors.map(line),
    '',
    'An exact or narrow pin held each package below its fixed release, out of reach of',
    '`npm update` and Dependabot. Each floor was proved to clear its advisories by a',
    `lockfile-only \`npm update\` and a fresh audit. Rules: ${OVERRIDE_ADR}.`,
    ...(held ? ['', 'A floor that is not `in-line`, or that keeps a `>=` override, needs a human:', 'auto-merge is withheld and the PR is labelled `needs-manual-review`.'] : []),
    '',
  ];
}

/**
 * Lists every advisory no floor could clear. Renders nothing when there is none.
 *
 * @param {ReadonlyArray<{ package: string, reason: string, ghsas: string[] }> | undefined} rejections The planner's rejections.
 * @returns {string[]} The section lines.
 */
function rejectionSection(rejections) {
  if (rejections === undefined || rejections.length === 0) return [];
  return [
    `## Unresolved advisories (${rejections.length})`,
    '',
    ...rejections.map((r) => `- \`${r.package}\`: ${r.reason}${r.detail ? ` — ${r.detail}` : ''} (${r.ghsas.join(', ')})`),
    '',
    'No override floor could clear these, so this refresh leaves them open. The audit gate',
    'fails the PR only for one `main` does not already have. The',
    '"Unresolved dependency advisories" issue, when one is open, lists them too.',
    `Reasons: ${OVERRIDE_ADR}. Gate: ${AUDIT_GATE_ADR}.`,
    '',
  ];
}

/**
 * Explains that the audit fix ran again without the release-age window and
 * why the workflow left the pull request unarmed. Renders nothing when the
 * gated fix sufficed.
 *
 * @param {boolean | undefined} ungatedFix Whether the retry without the window changed the lockfile.
 * @returns {string[]} The section lines.
 */
function ungatedFixSection(ungatedFix) {
  if (ungatedFix !== true) return [];
  return [
    '## Audit fix younger than the release-age window',
    '',
    'An advisory still failed the audit gate after the gated fix, so the fix ran once more',
    'without `--min-release-age` and changed the lockfile: it may lock releases published',
    `less than ${MIN_RELEASE_AGE_DAYS} days ago. Auto-merge is withheld and the PR is labelled`,
    '`needs-manual-review`: a maintainer must confirm those releases before it merges.',
    '',
  ];
}

/**
 * Explains that raising the override floors moved a pin held inside the
 * release-age window back, or could not be checked, and why the workflow
 * left the pull request unarmed. Renders nothing when no held pin moved.
 *
 * @param {boolean | undefined} heldMoved Whether the check after the floors failed.
 * @returns {string[]} The section lines.
 */
function heldMovedSection(heldMoved) {
  if (heldMoved !== true) return [];
  return [
    '## Held pin moved back by an override floor',
    '',
    'Raising the override floors moved a pin first locked inside the release-age window back',
    'to an older release, or that could not be checked; the run log names the pin. Any floor',
    'raised is kept, since it closes an advisory. Auto-merge is withheld and the PR is labelled',
    '`needs-manual-review`: a maintainer must confirm the older release before it merges.',
    '',
  ];
}

/**
 * Lists every override removed as redundant. Renders nothing when none was.
 *
 * @param {readonly string[] | undefined} pruned The removed override keys.
 * @returns {string[]} The section lines.
 */
function prunedSection(pruned) {
  if (pruned === undefined || pruned.length === 0) return [];
  return [
    `## Redundant overrides dropped (${pruned.length})`,
    '',
    ...pruned.map((name) => `- \`${name}\``),
    '',
    'Removing each one and regenerating its lockfile entries locked exactly the same',
    'versions, so it no longer shaped the tree.',
    '',
  ];
}

/**
 * Lists every `allowScripts` approval the refresh withdrew. Renders nothing
 * when none was.
 *
 * @param {readonly string[] | undefined} withdrawn The removed `<name>@<version>` pins.
 * @returns {string[]} The section lines.
 */
function withdrawnSection(withdrawn) {
  if (withdrawn === undefined || withdrawn.length === 0) return [];
  return [
    `## allowScripts approvals withdrawn (${withdrawn.length})`,
    '',
    ...withdrawn.map((pin) => `- \`${pin}\``),
    '',
    'Each approval guarded an install script the refreshed lockfile no longer requires.',
    'Removing one can never let a script run, so no review is owed. The workflow never',
    `rotates or adds an approval: that stays a human decision. Rules: ${OVERRIDE_ADR}.`,
    '',
  ];
}

/**
 * States the release-age window both commands ran under, whether the audit
 * fix ran again without it, and whether a pin first locked inside it was held.
 *
 * @param {{ ungatedFix?: boolean, heldMoved?: boolean }} summary Whether the retry without the window changed the lockfile, and whether a floor moved a held pin back.
 * @returns {string[]} The lines, inside the opening paragraph.
 */
function windowLines({ ungatedFix, heldMoved }) {
  const exempt = `\`${ALWAYS_AGE_EXEMPT}\` is exempt)`;
  return [
    `only releases at least ${MIN_RELEASE_AGE_DAYS} days old (\`--min-release-age=${MIN_RELEASE_AGE_DAYS}\`;`,
    ungatedFix === true ? `${exempt}, except the audit fix retried without the window, as below.` : `${exempt}.`,
    'A pin first locked inside that window',
    heldMoved === true
      ? 'is held where it is, unless an override floor moved it back, as below.'
      : 'is held where it is, never moved back to an older release.',
  ];
}

/**
 * States what was regenerated and whether package.json moved.
 *
 * @param {{ overridesChanged?: boolean, withdrawnPins?: readonly string[], ungatedFix?: boolean, heldMoved?: boolean }} summary What the refresh changed in package.json, and which steps left the release-age window or a held pin.
 * @returns {string[]} The opening paragraph.
 */
function introLines(summary) {
  const { overridesChanged, withdrawnPins } = summary;
  const edits = [];
  if (overridesChanged === true) edits.push('inside `overrides`');
  if (withdrawnPins !== undefined && withdrawnPins.length > 0) edits.push('by withdrawing `allowScripts` approvals');
  return [
    'Regenerated `package-lock.json` with `npm update --package-lock-only`, then',
    '`npm audit fix --package-lock-only` (never `--force`). Both re-resolve',
    'transitive dependencies inside the ranges their parents already allow, and take',
    ...windowLines(summary),
    edits.length > 0
      ? `\`package.json\` changed only ${edits.join(' and ')}, as listed below; the workflow verified no other field moved.`
      : '`package.json` is untouched.',
    '',
  ];
}

/**
 * Picks the sentence that says why the commit type is the right one.
 *
 * @param {object} summary The refresh summary.
 * @returns {keyof typeof RELEASE_RATIONALE} The rationale to print.
 */
function rationaleKey(summary) {
  if (summary.overridesChanged === true) return 'overrides';
  const pinsMoved = (summary.runtimeChanges?.length ?? 0) + (summary.devChanges?.length ?? 0) > 0;
  const withdrawn = (summary.withdrawnPins?.length ?? 0) > 0;
  return withdrawn && !pinsMoved ? 'withdrawn' : summary.commitType;
}

/**
 * Renders the pull-request body for an automated refresh.
 *
 * The body has to answer the reviewer's actual question — "what moved, and why
 * is it labelled this way?" — because the diff itself is thousands of lines of
 * lockfile noise in which the handful of real changes are invisible.
 */
export function formatRefreshBody(summary) {
  return [
    ...introLines(summary),
    ...majorSection(summary.majorBumps),
    ...floorSection(summary.floors),
    ...heldMovedSection(summary.heldMoved),
    ...rejectionSection(summary.rejections),
    ...ungatedFixSection(summary.ungatedFix),
    ...prunedSection(summary.pruned),
    ...withdrawnSection(summary.withdrawnPins),
    ...changeSection('Runtime pins', summary.runtimeChanges),
    ...changeSection('Development pins', summary.devChanges),
    RELEASE_RATIONALE[rationaleKey(summary)],
  ].join('\n');
}

/**
 * Lists the remedies that apply to the defects actually found.
 *
 * The two defect classes have genuinely different fixes, and offering the
 * wrong one is worse than offering none: a maintainer told to run the local
 * repair for an integrity downgrade would be chasing a fix that cannot exist.
 */
function remediesFor(audit) {
  const remedies = [];
  if (audit.foreignRegistries.length > 0) {
    remedies.push('Mirror-rewritten URLs are repairable locally:', '  npm run refresh-lockfile', '');
  }
  if (audit.weakIntegrities.length > 0) {
    remedies.push(
      'Missing or downgraded integrity is NOT repairable locally: a trustworthy hash must',
      'come from the public registry, which a mirrored machine cannot reach. Re-run the',
      '"Lockfile refresh" workflow, whose `npm update` re-reads it from registry.npmjs.org.',
    );
  }
  return remedies;
}

/** Renders the audit verdict as operator-facing console output. */
export function formatLockfileReport(audit) {
  if (audit.ok) {
    return 'package-lock.json is canonical: every tarball resolves from the public npm registry with a strong integrity hash.';
  }
  const lines = ['package-lock.json is NOT canonical.', ''];
  for (const e of audit.foreignRegistries) lines.push(`  foreign registry  ${e.path}  ->  ${e.resolved}`);
  for (const e of audit.weakIntegrities) lines.push(`  weak integrity    ${e.path}  ->  ${e.integrity || '(missing)'}`);
  return [...lines, '', ...remediesFor(audit)].join('\n');
}
