/**
 * Runs and reads the release workflow as written.
 *
 * Each architecture builds on its own native runner and pushes an untagged
 * candidate; the image is tagged only after both candidates passed their
 * smoke test. The smoke test installs and runs package code, so it holds no
 * write scope and publish takes nothing from it. A rehearsal runs the same
 * legs but must never reach Docker Hub or the release secrets. The
 * behavioural cases lift a step's `run:` script and run it the way Actions
 * runs a bash step, with `docker` replaced by a fake that logs its calls; the
 * structural cases pin the job graph that the scripts cannot see, and the
 * repository paths the release notes link to.
 */

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const RELEASE = '.github/workflows/release.yml';
const GHCR_IMAGE = 'ghcr.io/sergienko4/israeli-bank-importer';
const SHA = 'b'.repeat(40);
const AMD64_DIGEST = 'a'.repeat(64);
const ARM64_DIGEST = 'c'.repeat(64);
const BOTH_DIGESTS = { DIGEST_AMD64: `sha256:${AMD64_DIGEST}`, DIGEST_ARM64: `sha256:${ARM64_DIGEST}` };
const NOT_REHEARSAL = "needs.prepare.outputs.mode != 'rehearsal'";

/** bash runs every step; CI must have it, a laptop may lack it. */
const CAN_RUN = spawnSync('bash', ['--version']).status === 0 || process.env.CI === 'true';

const FAKE_DOCKER = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "\${FAKE_DIR}/docker-calls.log"
`;

/** Fields of a workflow step this suite reads. */
interface IStep {
  readonly id?: string;
  readonly if?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly with?: Readonly<Record<string, string | boolean>>;
}

/** Fields of a workflow job this suite reads. */
interface IJob {
  readonly needs?: string | readonly string[];
  readonly permissions?: Readonly<Record<string, string>>;
  readonly outputs?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly 'runs-on'?: string;
  readonly strategy?: {
    readonly 'fail-fast'?: boolean;
    readonly matrix?: { readonly include?: readonly Readonly<Record<string, string>>[] };
  };
  readonly steps: readonly IStep[];
}

/** What a step run left behind. */
interface IStepRun {
  readonly status: number | null;
  readonly outputs: Readonly<Record<string, string>>;
  readonly dockerCalls: readonly string[];
}

let bin = '';
let work = '';

beforeAll(() => {
  bin = mkdtempSync(join(tmpdir(), 'release-workflow-bin-'));
  writeFileSync(join(bin, 'docker'), FAKE_DOCKER);
  chmodSync(join(bin, 'docker'), 0o755);
});

afterAll(() => {
  rmSync(bin, { recursive: true, force: true });
});

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'release-workflow-'));
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

/** Fields of the release workflow this suite reads. */
interface IWorkflow {
  readonly permissions?: Readonly<Record<string, string>>;
  readonly jobs: Readonly<Record<string, IJob>>;
}

/**
 * Reads the release workflow.
 * @returns The parsed workflow.
 */
function workflow(): IWorkflow {
  return parse(readFileSync(join(ROOT, RELEASE), 'utf8')) as IWorkflow;
}

/**
 * Reads the jobs of the release workflow.
 * @returns The workflow's jobs by id.
 */
function jobs(): Readonly<Record<string, IJob>> {
  return workflow().jobs;
}

/**
 * Finds a step by its id; a missing id fails the calling test.
 * @param jobId - Job that owns the step.
 * @param stepId - Step id.
 * @returns The step.
 */
function step(jobId: string, stepId: string): IStep {
  const found = jobs()[jobId]?.steps.find((candidate) => candidate.id === stepId);
  if (found === undefined) throw new Error(`release.yml ${jobId} has no step with id ${stepId}`);
  return found;
}

/**
 * Lists the ids of a job's steps in order.
 * @param jobId - Job id.
 * @returns Step ids, with an empty string for a step without one.
 */
function stepIds(jobId: string): string[] {
  return (jobs()[jobId]?.steps ?? []).map((candidate) => candidate.id ?? '');
}

/**
 * Splits a step condition into its `&&` terms.
 * @param condition - The step's `if:` expression.
 * @returns The trimmed terms; empty when the condition uses `||`.
 */
function conjuncts(condition: string | undefined): string[] {
  if (condition === undefined || condition.includes('||')) return [];
  return condition.split('&&').map((term) => term.trim());
}

/**
 * Parses a GITHUB_OUTPUT file of `name=value` lines.
 * @param text - File contents.
 * @returns The outputs by name.
 */
function parseOutputs(text: string): Record<string, string> {
  const pairs = text
    .split('\n')
    .filter((line) => line.includes('='))
    .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]);
  return Object.fromEntries(pairs) as Record<string, string>;
}

/**
 * Runs a step's script the way Actions runs a bash step.
 * @param target - The step to run.
 * @param env - Environment the step sees.
 * @returns Exit status, outputs and the fake docker calls.
 */
function runStep(target: IStep, env: Readonly<Record<string, string>>): IStepRun {
  const outputFile = join(work, 'github-output');
  writeFileSync(outputFile, '');
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', target.run ?? 'exit 99'], {
    cwd: work,
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      FAKE_DIR: work,
      GITHUB_OUTPUT: outputFile,
      RUNNER_TEMP: work,
      GHCR_IMAGE,
      ...env,
    },
    timeout: 20_000,
  });
  const callLog = join(work, 'docker-calls.log');
  return {
    status: result.status,
    outputs: parseOutputs(readFileSync(outputFile, 'utf8')),
    dockerCalls: existsSync(callLog) ? readFileSync(callLog, 'utf8').trim().split('\n') : [],
  };
}

/**
 * Runs the release-mode step for one trigger.
 * @param env - Event name, tag and rehearsal inputs.
 * @returns The step run.
 */
function resolveMode(env: Readonly<Record<string, string>>): IStepRun {
  return runStep(step('prepare', 'mode'), {
    GITHUB_SHA: SHA,
    GITHUB_REF: 'refs/heads/main',
    GITHUB_REF_NAME: 'main',
    INPUT_TAG: '',
    INPUT_REHEARSAL: '',
    ...env,
  });
}

describe.runIf(CAN_RUN)('release workflow scripts', () => {
  it('publishes a pushed tag as itself, without the tooling overlay', () => {
    const run = resolveMode({ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/v1.44.0', GITHUB_REF_NAME: 'v1.44.0' });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual({ mode: 'tag-push', version: 'v1.44.0', ref: 'refs/tags/v1.44.0', overlay: 'false' });
  });

  it('republishes a dispatched tag from that tag with the tooling overlay', () => {
    const run = resolveMode({ GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TAG: 'v1.43.8', INPUT_REHEARSAL: 'false' });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual({ mode: 'republish', version: 'v1.43.8', ref: 'v1.43.8', overlay: 'true' });
  });

  it.each(['', 'v1.43', 'v1.43.8; id', '1.43.8'])('rejects the dispatched tag %j', (tag) => {
    const run = resolveMode({ GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TAG: tag, INPUT_REHEARSAL: 'false' });

    expect(run.status).toBe(1);
    expect(run.outputs).toEqual({});
  });

  it('rehearses the dispatched commit under the rehearsal version, ignoring any tag', () => {
    const run = resolveMode({ GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TAG: 'v1.43.8', INPUT_REHEARSAL: 'true' });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual({ mode: 'rehearsal', version: 'rehearsal', ref: SHA, overlay: 'false' });
  });

  it.each([
    { files: ['tests/e2e/image-contents.e2e.test.ts', 'config/vitest.config.e2e.ts'], mode: 'modern' },
    { files: ['tests/e2e/image-contents.e2e.test.ts'], mode: 'legacy' },
    { files: [], mode: 'legacy' },
  ])('picks the $mode smoke test for a tag with $files.length of its files', ({ files, mode }) => {
    for (const file of files) {
      mkdirSync(join(work, file, '..'), { recursive: true });
      writeFileSync(join(work, file), '');
    }

    expect(runStep(step('smoke', 'smoke_mode'), {}).outputs).toEqual({ mode });
  });

  it('hands on the built digest under its own architecture only', () => {
    const run = runStep(step('build', 'digest'), { DIGEST: `sha256:${ARM64_DIGEST}`, ARCH: 'arm64' });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual({ digest_arm64: `sha256:${ARM64_DIGEST}` });
  });

  it.each([
    { label: 'no digest', digest: '' },
    { label: 'a digest without its algorithm', digest: AMD64_DIGEST },
    { label: 'a digest that writes a second output', digest: `sha256:${AMD64_DIGEST}\ndigest_arm64=sha256:${ARM64_DIGEST}` },
  ])('hands on nothing for $label', ({ digest }) => {
    const run = runStep(step('build', 'digest'), { DIGEST: digest, ARCH: 'amd64' });

    expect(run.status).toBe(1);
    expect(run.outputs).toEqual({});
  });

  it.each([
    { label: 'no digest', digest: '' },
    { label: 'a short digest', digest: 'sha256:abc' },
    { label: 'a digest without its algorithm', digest: AMD64_DIGEST },
  ])('refuses to smoke test $label', ({ digest }) => {
    const run = runStep(step('smoke', 'candidate'), { DIGEST: digest });

    expect(run.status).toBe(1);
    expect(run.dockerCalls).toEqual([]);
  });

  it('smoke tests exactly the pushed digest under the E2E image name', () => {
    const run = runStep(step('smoke', 'candidate'), { DIGEST: `sha256:${AMD64_DIGEST}` });

    expect(run.status).toBe(0);
    expect(run.dockerCalls).toEqual([
      `pull ${GHCR_IMAGE}@sha256:${AMD64_DIGEST}`,
      `tag ${GHCR_IMAGE}@sha256:${AMD64_DIGEST} israeli-bank-importer:e2e`,
      'image inspect israeli-bank-importer:e2e',
    ]);
  });

  it.each([
    { label: 'one digest', amd64: `sha256:${AMD64_DIGEST}`, arm64: '' },
    { label: 'a short digest', amd64: 'sha256:abc', arm64: `sha256:${ARM64_DIGEST}` },
    { label: 'a digest without its algorithm', amd64: `sha256:${AMD64_DIGEST}`, arm64: ARM64_DIGEST },
    { label: 'one digest twice', amd64: `sha256:${AMD64_DIGEST}`, arm64: `sha256:${AMD64_DIGEST}` },
  ])('refuses to publish with $label', ({ amd64, arm64 }) => {
    expect(runStep(step('publish', 'digests'), { DIGEST_AMD64: amd64, DIGEST_ARM64: arm64 }).status).toBe(1);
  });

  it('accepts exactly the two platform digests', () => {
    expect(runStep(step('publish', 'digests'), BOTH_DIGESTS).status).toBe(0);
  });

  it('tags one index from both digests with every metadata tag', () => {
    const run = runStep(step('publish', 'index'), { ...BOTH_DIGESTS, TAGS: `${GHCR_IMAGE}:v1.44.0\n`, VERSION: 'v1.44.0' });

    expect(run.status).toBe(0);
    expect(run.dockerCalls).toEqual([
      `buildx imagetools create -t ${GHCR_IMAGE}:v1.44.0 ${GHCR_IMAGE}@sha256:${AMD64_DIGEST} ${GHCR_IMAGE}@sha256:${ARM64_DIGEST}`,
      `buildx imagetools inspect ${GHCR_IMAGE}:v1.44.0`,
    ]);
  });

  it('writes no index when metadata produced no tag', () => {
    const run = runStep(step('publish', 'index'), { ...BOTH_DIGESTS, TAGS: '\n', VERSION: 'v1.44.0' });

    expect(run.status).toBe(1);
    expect(run.dockerCalls).toEqual([]);
  });
});

describe('release workflow job graph', () => {
  it.each([
    'login_dockerhub',
    'install_regctl',
    'push_dockerhub',
    'dockerhub_warning',
    'sbom',
    'notes',
    'gh_release',
    'dockerhub_description',
  ])('skips publish step %s in a rehearsal', (id) => {
    expect(conjuncts(step('publish', id).if)).toContain(NOT_REHEARSAL);
  });

  it('gives a rehearsal no step that reads a secret besides the GHCR token', () => {
    const readers = Object.values(jobs())
      .flatMap((job) => job.steps)
      .filter((candidate) => /secrets\.(?!GITHUB_TOKEN\b)/.test(JSON.stringify(candidate)));

    expect(readers.length).toBeGreaterThan(0);
    for (const reader of readers) expect(conjuncts(reader.if), reader.id).toContain(NOT_REHEARSAL);
  });

  it('skips the manifest checks in a rehearsal, which has no tag', () => {
    expect(stepIds('prepare')).toEqual(['mode', 'checkout', 'manifest', 'changelog']);
    for (const id of stepIds('prepare').slice(1)) {
      expect(conjuncts(step('prepare', id).if), id).toContain("steps.mode.outputs.mode != 'rehearsal'");
    }
  });

  it('grants each job only the token scopes it uses', () => {
    expect(workflow().permissions).toEqual({ contents: 'read' });
    expect(jobs().prepare?.permissions).toEqual({ contents: 'read' });
    expect(jobs().build?.permissions).toEqual({ contents: 'read', packages: 'write' });
    expect(jobs().smoke?.permissions).toEqual({ contents: 'read', packages: 'read' });
    expect(jobs().publish?.permissions).toEqual({ contents: 'read', packages: 'write' });
  });

  it('leaves the job token out of every checkout', () => {
    const checkouts = Object.values(jobs())
      .flatMap((job) => job.steps)
      .filter((candidate) => candidate.uses?.startsWith('actions/checkout@'));

    expect(checkouts.length).toBeGreaterThan(0);
    for (const checkout of checkouts) expect(checkout.with?.['persist-credentials'], checkout.id).toBe(false);
  });

  it('publishes only after both smoke legs, which run only after both builds', () => {
    expect(jobs().publish?.needs).toEqual(['prepare', 'build', 'smoke']);
    expect(jobs().smoke?.needs).toEqual(['prepare', 'build']);
    expect(jobs().build?.needs).toBe('prepare');
  });

  it('builds each architecture once on its native runner and stops both on a failure', () => {
    const build = jobs().build;

    expect(build?.['runs-on']).toBe('${{ matrix.runner }}');
    expect(build?.strategy?.matrix?.include).toEqual([
      { arch: 'amd64', runner: 'ubuntu-24.04' },
      { arch: 'arm64', runner: 'ubuntu-24.04-arm' },
    ]);
    expect(build?.strategy?.['fail-fast']).toBe(true);
  });

  it('smoke tests each candidate on the runner that built it', () => {
    expect(jobs().smoke?.['runs-on']).toBe(jobs().build?.['runs-on']);
    expect(jobs().smoke?.strategy).toEqual(jobs().build?.strategy);
  });

  it('emulates no architecture and builds one platform per leg', () => {
    const allSteps = Object.values(jobs()).flatMap((job) => job.steps);

    expect(allSteps.filter((candidate) => candidate.uses?.includes('setup-qemu-action'))).toEqual([]);
    expect(step('build', 'build').with?.platforms).toBe('linux/${{ matrix.arch }}');
  });

  it('pushes the candidate by digest so the build writes no tag', () => {
    expect(step('build', 'build').with).toMatchObject({ 'push-by-digest': 'true', load: 'false' });
    expect(step('build', 'build').with).not.toHaveProperty('push');
  });

  it('hands on the digest the build of its own leg pushed, once that build passed', () => {
    expect(stepIds('build')).toEqual(['checkout', 'overlay', 'login_ghcr', 'meta', 'build', 'layers', 'digest']);
    expect(step('build', 'digest').if).toBeUndefined();
    expect(step('build', 'digest').env).toEqual({ DIGEST: '${{ steps.build.outputs.digest }}', ARCH: '${{ matrix.arch }}' });
  });

  it('checks out and pulls the candidate before picking the smoke test, and picks it before installing for it', () => {
    expect(stepIds('smoke')).toEqual(['checkout', 'overlay', 'login_ghcr', 'candidate', 'smoke_mode', 'setup', 'smoke', 'smoke_legacy']);
  });

  it('installs only for the modern smoke test', () => {
    expect(step('smoke', 'setup').uses).toBe('./.github/actions/ci/setup');
    expect(step('smoke', 'setup').if).toBe("steps.smoke_mode.outputs.mode == 'modern'");
    expect(step('smoke', 'smoke').if).toBe("steps.smoke_mode.outputs.mode == 'modern'");
    expect(step('smoke', 'smoke_legacy').if).toBe("steps.smoke_mode.outputs.mode == 'legacy'");
  });

  it('smoke tests the prepared ref with the CI tooling of this workflow', () => {
    expect(step('smoke', 'checkout').with?.ref).toBe('${{ needs.prepare.outputs.ref }}');
    expect(step('smoke', 'overlay').if).toBe(step('build', 'overlay').if);
  });

  it('takes the digests publish tags from build alone, which runs no package code', () => {
    const arches = jobs().build?.strategy?.matrix?.include?.map((leg) => leg.arch) ?? [];
    const read = [...JSON.stringify(jobs().publish).matchAll(/needs\.([\w-]+)\.outputs/g)].map((match) => match[1]);

    expect(arches.length).toBeGreaterThan(0);
    for (const arch of arches) {
      expect(jobs().build?.outputs?.[`digest_${arch}`], arch).toBe(`\${{ steps.digest.outputs.digest_${arch} }}`);
      expect(jobs().publish?.env?.[`DIGEST_${arch.toUpperCase()}`], arch).toBe(`\${{ needs.build.outputs.digest_${arch} }}`);
    }
    expect(step('smoke', 'candidate').env?.DIGEST).toBe("${{ needs.build.outputs[format('digest_{0}', matrix.arch)] }}");
    expect(new Set(read)).toEqual(new Set(['prepare', 'build']));
    expect(jobs().smoke?.outputs).toBeUndefined();
    expect(stepIds('publish').indexOf('digests')).toBeLessThan(stepIds('publish').indexOf('index'));
  });

  it('neither reads nor writes an artifact in publish, since smoke can write the run artifacts', () => {
    const publish = jobs().publish?.steps ?? [];

    expect(publish.length).toBeGreaterThan(0);
    expect(publish.filter((candidate) => /^actions\/(upload|download)-artifact@/.test(candidate.uses ?? ''))).toEqual([]);
    expect(step('publish', 'sbom').with).toMatchObject({ 'upload-artifact': false, 'upload-release-assets': false });
  });

  it('logs in and tags GHCR before the Docker Hub mirror, from full history', () => {
    const ids = stepIds('publish');

    expect(step('publish', 'checkout').with?.['fetch-depth']).toBe(0);
    expect(ids.indexOf('checkout')).toBeLessThan(ids.indexOf('login_ghcr'));
    expect(ids.indexOf('login_ghcr')).toBeLessThan(ids.indexOf('index'));
    expect(ids.indexOf('index')).toBeLessThan(ids.indexOf('push_dockerhub'));
    expect(ids.indexOf('login_dockerhub')).toBeLessThan(ids.indexOf('push_dockerhub'));
    expect(ids.indexOf('checkout')).toBeLessThan(ids.indexOf('dockerhub_description'));
  });

  it('tags the index with the prepared version only', () => {
    expect(step('publish', 'meta_ghcr').with?.tags).toBe('${{ needs.prepare.outputs.version }}');
    expect(step('publish', 'index').run).toContain('imagetools create');
    expect(
      Object.values(jobs())
        .flatMap((job) => job.steps)
        .filter((candidate) => candidate.run?.includes('imagetools create')),
    ).toHaveLength(1);
  });
});

describe('release notes', () => {
  it('link the upgrade guide, and only repository paths that exist', () => {
    const repoPath = /https:\/\/github\.com\/sergienko4\/israeli-bank-scrapers-to-actual-budget\/(?:blob|tree)\/main\/([^)\s"'#?]+)/g;
    const script = (step('publish', 'notes').run ?? '')
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    const linked = [...script.matchAll(repoPath)].map((match) => match[1]);

    expect(linked).toContain('docs/UPGRADING.md');
    for (const path of linked) expect(existsSync(join(ROOT, path)), path).toBe(true);
  });

  it('have users set the new tag before they pull, since the compose file pins one', () => {
    const script = step('publish', 'notes').run ?? '';
    const upgrading = script.slice(script.indexOf('## Upgrading'));
    const pull = upgrading.indexOf('docker compose pull');

    expect(pull).toBeGreaterThan(0);
    expect(upgrading.slice(0, pull)).toContain('${VERSION}');
  });

  it("have users move the portal's tag too, since it must run the importer's release", () => {
    const script = step('publish', 'notes').run ?? '';
    const upgrading = script.slice(script.indexOf('## Upgrading'));
    const pull = upgrading.indexOf('docker compose pull');

    expect(pull).toBeGreaterThan(0);
    expect(upgrading.slice(0, pull)).toContain('portal');
  });
});
