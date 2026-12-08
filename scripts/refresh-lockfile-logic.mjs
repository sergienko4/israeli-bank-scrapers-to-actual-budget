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

/** Lists the `[path, entry]` pairs of every package recorded in a lockfile. */
function packageEntries(lockText) {
  const parsed = parseLockfile(lockText);
  const packages = isRecord(parsed) && isRecord(parsed.packages) ? parsed.packages : {};
  return Object.entries(packages).filter(([, entry]) => isRecord(entry));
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
 * every version bump.
 */
function versionIndex(lockText, wantDev) {
  const named = packageEntries(lockText).filter(([path]) => path !== '');
  const matching = named.filter(([, entry]) => (entry.dev === true) === wantDev);
  return new Map(matching.map(([path, entry]) => [path, entry.version]));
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
 * scripts/release-signal-logic.mjs exists to prevent.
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

const SEMVER_PARTS = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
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
 * Whether a pin moved to a lower release in semver precedence, where build
 * metadata never orders. A version that does not parse counts as lower: an
 * unknown move is never read as safe.
 */
function isLower(change) {
  const from = SEMVER_PARTS.exec(change.from ?? '');
  const to = SEMVER_PARTS.exec(change.to ?? '');
  if (from === null || to === null) return true;
  for (const part of [1, 2, 3]) {
    const order = compareNumbers(to[part], from[part]);
    if (order !== 0) return order < 0;
  }
  return comparePrerelease(to[4], from[4]) < 0;
}

/**
 * Indexes a lockfile by path: every entry, root included, and the version of
 * every non-root entry. The root records the project itself, so it has no
 * version worth comparing but its declared dependencies still matter.
 */
function lockIndex(lockText) {
  const entries = new Map(packageEntries(lockText));
  const named = [...entries].filter(([path]) => path !== '');
  return { entries, versions: new Map(named.map(([path, entry]) => [path, entry.version])) };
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

/** Finds the lockfile path node would load for `name` when `consumerPath` requires it. */
function resolvePath(entries, consumerPath, name) {
  return lookupChain(consumerPath)
    .map((base) => (base === '' ? `node_modules/${name}` : `${base}/node_modules/${name}`))
    .find((candidate) => entries.has(candidate));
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
 */
function resolvedCopy(index, consumerPath, name) {
  const found = resolvePath(index.entries, consumerPath, name);
  if (found === undefined) return undefined;
  const path = followLink(index.entries, found) ?? found;
  return { path, version: index.entries.get(path)?.version };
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
 * Lists the paths a consumer occupied before the refresh.
 *
 * A path present on both sides is the consumer itself. Otherwise npm moved
 * the consumer — hoisted it or nested it anew — so its earlier copies are
 * matched by package name: the same version first, then the same major
 * line, any version after that. A different major line is a different
 * release whose dependencies say nothing about this one, so it is consulted
 * only when nothing closer exists. A package absent before the refresh has
 * no earlier copy and yields none.
 */
function priorConsumers(before, consumer, afterEntry) {
  if (before.entries.has(consumer)) return [consumer];
  const copies = before.byName.get(packageNameFromPath(consumer));
  if (copies === undefined) return [];
  const same = copies.get(afterEntry.version);
  if (same !== undefined) return same;
  const line = sameLineCopies(copies, afterEntry.version);
  return line.length > 0 ? line : [...copies.values()].flat();
}

/** Maps each copy in `after` to the entries that load it, each with the name it declares for that copy. */
function loadersByCopy(after) {
  const loaders = new Map();
  for (const [path, entry] of after.entries) {
    for (const name of new Set(declaredNames(entry))) {
      const copy = resolvedCopy(after, path, name);
      if (copy === undefined) continue;
      const list = loaders.get(copy.path) ?? [];
      list.push({ path, name });
      loaders.set(copy.path, list);
    }
  }
  return loaders;
}

/** Whether the folder of `consumer` held another release line before while copies on its own line sat elsewhere. */
function leftItsLine(index, consumer, afterEntry) {
  const copies = index.before.byName.get(packageNameFromPath(consumer)) ?? new Map();
  const onLine = sameLineCopies(copies, afterEntry.version);
  return index.before.entries.has(consumer) && onLine.length > 0 && !onLine.includes(consumer);
}

/**
 * Lists the earlier copies an entry that loads another stands for: itself
 * when it kept its folder and release line, else the copies its own loaders
 * loaded for it before, or `undefined` when those cannot say.
 */
function earlierSelves(index, path) {
  if (index.before.entries.has(path) && !leftItsLine(index, path, index.after.entries.get(path))) return [path];
  return loaderPriors(index, path);
}

/**
 * Lists the copies of `name` that the earlier copies of `loader` loaded, or
 * `undefined` when it has none or one of them did not ask for `name`.
 */
function loadedBefore(index, loader, name) {
  const earlier = earlierSelves(index, loader) ?? [];
  const copies = earlier.map((path) => {
    const was = index.before.entries.get(path);
    return was !== undefined && declaredNames(was).includes(name) ? resolvedCopy(index.before, path, name) : undefined;
  });
  if (copies.length === 0 || copies.includes(undefined)) return undefined;
  return copies.map((copy) => copy.path);
}

/** Lists what `loaderPriors` traces for `consumer`, or `undefined` when an entry that loads it cannot say. */
function tracedPriors(index, consumer) {
  const loaders = index.loaders.get(consumer) ?? [];
  const priors = new Set();
  for (const { path, name } of loaders) {
    const copies = loadedBefore(index, path, name);
    if (copies === undefined) return undefined;
    for (const copy of copies) priors.add(copy);
  }
  return priors.size > 0 ? [...priors] : undefined;
}

/**
 * Lists the copies that the entries loading `consumer` loaded for it before
 * the refresh, or `undefined` when one of them cannot say: it is new to the
 * lockfile or newly asks for the name. An entry that moved stands for the
 * copies its own loaders loaded for it, traced the same way, and an entry
 * reached again through a dependency cycle cannot say. Each consumer is
 * traced once per index.
 */
function loaderPriors(index, consumer) {
  if (index.lineage.has(consumer)) return index.lineage.get(consumer);
  index.lineage.set(consumer, undefined);
  const priors = tracedPriors(index, consumer);
  index.lineage.set(consumer, priors);
  return priors;
}

/**
 * Lists the earlier copies a consumer is compared with when checking held
 * pins: those `priorConsumers` matches, except in a folder that held another
 * release line while copies on the consumer's own line sat elsewhere. npm
 * either hoisted one of those into the folder or moved the folder to the new
 * line in place, and only the entries that load the consumer tell which, so
 * it stands for the copies they loaded for it before. When one of them
 * cannot say, the folder's earlier occupant is the one compared, so a
 * consumer that is not wholly a hoisted copy is judged as it sat.
 */
function loweringPriors(index, consumer, afterEntry) {
  if (!leftItsLine(index, consumer, afterEntry)) return priorConsumers(index.before, consumer, afterEntry);
  return loaderPriors(index, consumer) ?? [consumer];
}

/**
 * Lists the versions of `name` that earlier copies of a consumer loaded.
 *
 * Only copies that declared `name` count: a dependency the refresh added has
 * nothing to break from, so it is never compared against an unrelated copy
 * that happened to sit on the old lookup chain.
 */
function priorVersions(before, priors, name) {
  return priors
    .filter((prior) => declaredNames(before.entries.get(prior)).includes(name))
    .map((prior) => resolvedCopy(before, prior, name))
    .filter((copy) => copy !== undefined)
    .map((copy) => copy.version);
}

/**
 * Describes a consumer's copy of `name` when `request.isChange` holds between
 * any version an earlier copy of that consumer loaded and the one it loads now.
 *
 * A moved consumer can have several earlier copies that loaded different
 * versions, and nothing in the lockfile says which one npm kept. The check
 * fails closed: one earlier copy the change holds against is enough, and the
 * change reports that copy's version.
 */
function consumerChange(before, after, request) {
  const target = resolvedCopy(after, request.consumer, request.name);
  if (target === undefined) return undefined;
  const to = target.version;
  const from = priorVersions(before, request.priors, request.name).find(
    (prior) => prior !== to && request.isChange({ from: prior, to }),
  );
  return from === undefined ? undefined : { path: target.path, from, to };
}

/**
 * Lists every dependency the entries of `after` declare, once per name: the
 * consumer, the earlier copies `priorsOf` matches it to and the declared name.
 */
function dependencyEdges(after, priorsOf) {
  return [...after.entries].flatMap(([consumer, afterEntry]) => {
    const priors = priorsOf(consumer, afterEntry);
    return [...new Set(declaredNames(afterEntry))].map((name) => ({ consumer, priors, name }));
  });
}

/**
 * Lists the copies that consumers present before the refresh now load, where
 * `policy.isChange` holds against a copy that an earlier copy of the
 * consumer, as `policy.priorsOf` matches them, loaded.
 */
function consumerChanges(before, after, policy) {
  return dependencyEdges(after, policy.priorsOf)
    .map((edge) => consumerChange(before, after, { ...edge, isChange: policy.isChange }))
    .filter((change) => change !== undefined);
}

/** Keeps the first change recorded for each path. */
function uniqueByPath(changes) {
  const byPath = new Map();
  for (const change of changes) if (!byPath.has(change.path)) byPath.set(change.path, change);
  return [...byPath.values()];
}

/** Groups the paths in a path→version index by package name and version. */
function versionsByName(paths) {
  const byName = new Map();
  for (const [path, version] of paths) {
    const name = packageNameFromPath(path);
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
 * Three shapes are caught. A path present on both sides that re-pins across
 * a boundary is the plain case. A version that npm installs at a new path — a
 * hoisted copy kept while a nested one lands next to it, or a hoisted copy
 * moved under its parent — is caught by name: a version the package never
 * had before is listed when it is breaking relative to every version the
 * package had. The last shape is per consumer: a dependant whose resolved
 * copy of a package crosses a boundary is listed even when that version
 * already sat elsewhere in the tree, because the dependant itself now loads
 * a new major. A dependant npm moved is compared through its earlier copies,
 * matched by name — preferring the same version, then the same major line —
 * and only for a package it declared on both sides; when those copies loaded
 * different majors, breaking from any one of them is enough, because the
 * lockfile cannot say which copy npm kept. The
 * dependant's copy is found the way node finds it — through every ancestor
 * folder, so a nested workspace reaches its parent's copies — and an npm
 * `link` is followed to the folder it points at, so a workspace or `file:`
 * dependency is judged by the version it actually installs. A brand-new
 * package has nothing to break from and is not listed; neither is a
 * removal. Each path is listed once.
 */
export function findMajorBumps(beforeText, afterText) {
  const before = lockIndex(beforeText);
  const after = lockIndex(afterText);
  const repinned = diffVersions(before.versions, after.versions)
    .filter((change) => before.versions.has(change.path) && after.versions.has(change.path))
    .filter(crossesBreakingBoundary);
  const relocated = relocatedMajors(before.versions, after.versions);
  const prior = { ...before, byName: versionsByName(before.versions) };
  const consumer = consumerChanges(before, after, {
    isChange: crossesBreakingBoundary,
    priorsOf: (path, entry) => priorConsumers(prior, path, entry),
  });
  return uniqueByPath([...repinned, ...relocated, ...consumer]).sort((a, b) =>
    a.path.localeCompare(b.path),
  );
}

/**
 * Lists every installed copy a lockfile records: the folder name `npm update`
 * matches, the registry package installed there (an `npm:` alias installs a
 * package under another name) and its version. The root, workspace folders,
 * links, entries without a version and bundled copies are skipped: a bundled
 * copy ships inside its parent's tarball, so `npm update` never resolves it.
 *
 * @param {string} lockText The raw lockfile.
 * @returns {{ name: string, release: string, pkg: string }[]} One item per locked copy, `release` as `pkg@version`.
 */
function lockedCopies(lockText) {
  return packageEntries(lockText)
    .filter(([path, entry]) => path.includes('node_modules/') && entry.link !== true && entry.inBundle !== true)
    .filter(([, entry]) => typeof entry.version === 'string')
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

/** Names the release line of a package version as `name@line`, or `undefined` for a version with no line. */
function lineKey(name, version) {
  const line = breakingKey(version);
  return line === undefined ? undefined : `${name}@${line}`;
}

/** Indexes a regeneration so that each consumer can be matched to its earlier copies and the entries that load it. */
function copyIndex(before, after) {
  return {
    before: { ...before, byName: versionsByName(before.versions) },
    after,
    left: versionsByName(after.versions),
    loaders: loadersByCopy(after),
    lineage: new Map(),
  };
}

/**
 * Lists the earlier copies a consumer stands for when its held dependencies
 * are judged: the consumer itself when its path held the same release line,
 * else every copy of its name on that line, as `priorConsumers` matches them,
 * else the copies of its name on release lines no copy holds any more. A copy
 * on a line some copy still holds never matches, so a new major beside an old
 * one counts as newly loading what it loads, which is the side that reports.
 * `asksAnew` also matches this way, so the hold-back can follow such a major.
 */
function movedFrom(index, consumer) {
  const { before, after, left } = index;
  const line = breakingKey(after.versions.get(consumer));
  const onLine = (path) => breakingKey(before.versions.get(path)) === line;
  if (before.entries.has(consumer) && onLine(consumer)) return [consumer];
  const name = packageNameFromPath(consumer);
  const copies = [...(before.byName.get(name)?.values() ?? [])].flat();
  const sameLine = copies.filter(onLine);
  if (sameLine.length > 0) return sameLine;
  const remaining = new Set([...(left.get(name)?.keys() ?? [])].map(breakingKey));
  return copies.filter((path) => !remaining.has(breakingKey(before.versions.get(path))));
}

/**
 * Sorts what dependants load of the held packages into the copies they load
 * through a dependency no earlier copy of them declared, and the releases an
 * earlier copy loaded that they still load or moved up from, as `name@version`.
 */
function heldEdges(index, held) {
  const { before, after } = index;
  const fresh = new Set();
  const kept = new Set();
  for (const { consumer, priors, name } of dependencyEdges(after, (path) => movedFrom(index, path))) {
    const now = held.includes(name) ? resolvedCopy(after, consumer, name) : undefined;
    if (now === undefined) continue;
    const was = priorVersions(before, priors, name);
    if (was.length === 0) fresh.add(now.path);
    for (const from of was) if (!isLower({ from, to: now.version })) kept.add(`${name}@${from}`);
  }
  return { fresh, kept };
}

/** Lists the releases on a release line that copies of a held package held before and none holds after. */
function lostReleases(before, after, held) {
  const left = versionsByName(after.versions);
  return [...versionsByName(before.versions)]
    .filter(([name]) => held.includes(name))
    .flatMap(([name, versions]) => [...versions.keys()].map((version) => ({ name, version })))
    .filter(({ name, version }) => lineKey(name, version) !== undefined && left.get(name)?.has(version) !== true);
}

/** Maps each release line among `releases` to its highest release. */
function highestPerLine(releases) {
  const tops = new Map();
  for (const { name, version } of releases) {
    const key = lineKey(name, version);
    const top = tops.get(key);
    if (top === undefined || isLower({ from: version, to: top })) tops.set(key, version);
  }
  return tops;
}

/**
 * Lists each copy of a held package that a dependant newly loads below a
 * release the regeneration abandoned on the same line, as moved back from the
 * highest such release. A release is abandoned when no copy holds it any more
 * and no dependant that loaded it now loads it or a higher release.
 */
function supplantingCopies(index, held) {
  const { before, after } = index;
  const lost = lostReleases(before, after, held);
  if (lost.length === 0) return [];
  const { fresh, kept } = heldEdges(index, held);
  const abandoned = highestPerLine(lost.filter(({ name, version }) => !kept.has(`${name}@${version}`)));
  return [...fresh].flatMap((path) => {
    const to = after.versions.get(path);
    const from = abandoned.get(lineKey(packageNameFromPath(path), to));
    return from !== undefined && isLower({ from, to }) ? [{ path, from, to }] : [];
  });
}

/**
 * Lists the held pins a regeneration moved back: each copy of a held package
 * that a dependant present before it now loads at a lower release than an
 * earlier copy of that dependant loaded, and each copy a dependant newly
 * loads below a release of that package the regeneration abandoned.
 *
 * `npm update <name>` re-resolves what the named package loads, so a parent's
 * new release can pin a held package, which no command named, below the
 * release it is held at: in place, or as an older copy nested under the
 * parent. It can also drop the held package for a new one that pins it
 * lower, which no dependant present before loads. So a release no copy holds
 * any more, and that no dependant which loaded it now loads or moved up from,
 * is abandoned, and a copy a dependant newly loads — one that no earlier copy
 * of that dependant on its release line declared or, with none there, no
 * earlier copy on a line the regeneration emptied — is reported when it sits
 * below the highest abandoned release of its line: the major, or the minor or
 * patch of a `0.x` release. An older copy a new package nests beside a held
 * one that stays or rises, a held copy npm moved to another folder and a
 * release every dependant of which moved up are not reported. A move to
 * another line is left to the dependants present before. A dependant is
 * matched to its earlier copies as `findMajorBumps` matches it, except one
 * in a folder another release line of it left while copies on its own line
 * sat elsewhere: that one is matched to the copies the entries that load it
 * loaded for it before, an entry that moved traced the same way, or, when one
 * of them newly asks for it, to the folder's earlier occupant. A
 * version that does not parse counts as lower. Each path is listed once,
 * sorted.
 *
 * @param {string} beforeText The lockfile before the regeneration.
 * @param {string} afterText The regenerated lockfile.
 * @param {readonly string[]} held The folder names held inside the release-age window.
 * @returns {{ path: string, from: string | undefined, to: string | undefined }[]} One change per lowered copy.
 */
export function findLoweredPins(beforeText, afterText, held) {
  const index = copyIndex(lockIndex(beforeText), lockIndex(afterText));
  const lowered = [
    ...consumerChanges(index.before, index.after, {
      isChange: isLower,
      priorsOf: (path, entry) => loweringPriors(index, path, entry),
    }),
    ...supplantingCopies(index, held),
  ];
  return uniqueByPath(lowered)
    .filter((change) => held.includes(packageNameFromPath(change.path)))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** Lists the entries of `after`, the root aside, at a new path or a new version. */
function changedEntries(before, after) {
  return [...after.entries].filter(
    ([path, entry]) => path !== '' && (!before.versions.has(path) || before.versions.get(path) !== entry.version),
  );
}

/** The range an entry declares for `name`, from the first dependency field that names it. */
function declaredRange(entry, name) {
  const field = DEPENDENCY_FIELDS.find((candidate) => isRecord(entry?.[candidate]) && Object.hasOwn(entry[candidate], name));
  return field === undefined ? undefined : entry[field][name];
}

/**
 * Whether a changed entry declares `name` with a range no earlier copy of it
 * declared, so its new release changed what it accepts. A range is new when
 * it is new against the earlier copies `priorConsumers`, `movedFrom` or
 * `loweringPriors` matches, so every dependency `findLoweredPins` reads as
 * new is one the hold-back can follow. A package new to the lockfile has no
 * earlier copy, so any range it declares is new.
 */
function asksAnew(index, [path, entry], name) {
  const range = declaredRange(entry, name);
  if (range === undefined) return false;
  const declared = (prior) => declaredRange(index.before.entries.get(prior), name) === range;
  const newTo = (priors) => !priors.some(declared);
  return (
    newTo(priorConsumers(index.before, path, entry)) ||
    newTo(movedFrom(index, path)) ||
    newTo(loweringPriors(index, path, entry))
  );
}

/** Adds to `names` each changed entry that asks anew for one of them, until none is added. */
function closeOverPullers(names, changed, index) {
  const closed = new Set(names);
  let grown = true;
  while (grown) {
    grown = false;
    for (const change of changed) {
      const name = packageNameFromPath(change[0]);
      if (closed.has(name) || ![...closed].some((pulled) => asksAnew(index, change, pulled))) continue;
      closed.add(name);
      grown = true;
    }
  }
  return closed;
}

/**
 * Lists the packages an update named whose regeneration pulled a lowered
 * pin: each changed copy whose new release asks for the lowered package with
 * a range that none of its earlier copies declared, under any way
 * `findLoweredPins` matches a dependant to its earlier copies, then each
 * changed copy that asks anew for one of those, and so on.
 *
 * A copy changed when it sits at a new path or a new version. `npm update`
 * re-resolves what a named package loads, so a named package that pulls the
 * lowered one only through another changed package is held back with it. A
 * package whose new release still asks for it as before did not pull it, and
 * neither did one that loads it unchanged. Sorted.
 *
 * @param {string} beforeText The lockfile before the regeneration.
 * @param {string} afterText The regenerated lockfile.
 * @param {{ update: readonly string[], lowered: readonly { path: string }[] }} request The names the update named and the pins it moved back.
 * @returns {string[]} The named packages to leave out of a retry.
 */
export function holdBackFor(beforeText, afterText, request) {
  const before = lockIndex(beforeText);
  const after = lockIndex(afterText);
  const pulling = closeOverPullers(
    request.lowered.map((change) => packageNameFromPath(change.path)),
    changedEntries(before, after),
    copyIndex(before, after),
  );
  return request.update.filter((name) => pulling.has(name)).sort();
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
  const held = needsReview(floors, []);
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
    'No override floor could clear these, so the audit gate still fails. Auto-merge',
    'is withheld and the PR is labelled `needs-manual-review`. The',
    `"Unresolved dependency advisories" issue, when one is open, lists them too. Reasons: ${OVERRIDE_ADR}.`,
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
    `without \`--min-release-age\` and changed the lockfile: it may lock releases published`,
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
    'to an older release, or that could not be checked; the run log names the pin. The floors',
    'are kept, since each closes an advisory. Auto-merge is withheld and the PR is labelled',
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
 * States what was regenerated and whether package.json moved.
 *
 * @param {{ overridesChanged?: boolean, withdrawnPins?: readonly string[], heldMoved?: boolean }} summary What the refresh changed in package.json, and whether a floor moved a held pin back.
 * @returns {string[]} The opening paragraph.
 */
function introLines({ overridesChanged, withdrawnPins, heldMoved }) {
  const edits = [];
  if (overridesChanged === true) edits.push('inside `overrides`');
  if (withdrawnPins !== undefined && withdrawnPins.length > 0) edits.push('by withdrawing `allowScripts` approvals');
  return [
    'Regenerated `package-lock.json` with `npm update --package-lock-only`, then',
    '`npm audit fix --package-lock-only` (never `--force`). Both re-resolve',
    'transitive dependencies inside the ranges their parents already allow, and take',
    `only releases at least ${MIN_RELEASE_AGE_DAYS} days old (\`--min-release-age=${MIN_RELEASE_AGE_DAYS}\`;`,
    `\`${ALWAYS_AGE_EXEMPT}\` is exempt). A pin first locked inside that window`,
    heldMoved === true
      ? 'is held where it is, unless an override floor moved it back, as below.'
      : 'is held where it is, never moved back to an older release.',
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
