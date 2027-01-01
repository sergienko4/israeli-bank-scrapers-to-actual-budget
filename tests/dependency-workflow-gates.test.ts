/**
 * Runs the fail-closed gates of the dependency workflows as written.
 *
 * Each case lifts one step's `run:` script out of its workflow and runs it
 * the way Actions runs a bash step, with `gh`, `git` and `node` replaced by
 * fakes that answer from fixtures. The assertions read the step's outputs
 * and exit status, so a rewrite of the shell must still fail closed in the
 * same cases: a refresh summary without a major count, a refresh branch with
 * no proven push lock, a Dependabot pull request carrying more than one
 * Dependabot commit, a CI verdict read from anything but the newest CI run
 * for the head, a run that cannot name its pull request, a decision lock
 * that lets a stale run cancel the current head's waiting run, a rebase
 * queue stalled by one pull request it cannot read, and a push to main that
 * regenerates a refresh main has not moved past, or one from a fork. Two
 * suites read every workflow: one pins which jobs can write with the job
 * token and refuses a checkout that leaves it in `.git/config` in any of
 * them; the other refuses package code in any job that can read a release
 * secret or write contents, id-token, packages or pages. A last suite pins
 * every line the repository runs pip on to the two hash-checked docs
 * installs, and refuses a lock they read that is not hash-pinned as
 * pip-compile writes it or no longer matches its `.in` file.
 */

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';

import { ALWAYS_AGE_EXEMPT, MIN_RELEASE_AGE_DAYS } from '../scripts/override-floor-logic.mjs';
import { lockFindings, pipLines } from './helpers/PipInstalls.js';
import { persistedTokenJobs, writeScopes } from './helpers/WorkflowPermissions.js';
import { privilegeFindings } from './helpers/WorkflowPrivilege.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const REFRESH = '.github/workflows/lockfile-refresh.yml';
const AUTOMERGE = '.github/workflows/dependabot-auto-merge.yml';
const SYNC = '.github/workflows/lockfile-sync.yml';
const PR_PIPELINE = '.github/workflows/pr.yml';
const PIN_NPM = '.github/actions/ci/pin-npm';
const REPO = 'sergienko4/israeli-bank-scrapers-to-actual-budget';
const TITLE = 'fix(deps): refresh package-lock.json';
const BODY = 'Refreshed 3 transitive pins: katex 0.18.9 -> 0.18.10.';
const HEAD_SHA = 'a'.repeat(40);
const BRANCH = 'chore/lockfile-refresh-1';
const DEPENDABOT_EMAIL = '49699333+dependabot[bot]@users.noreply.github.com';

/** bash and jq run every step; CI must have both, a laptop may lack them. */
const HAS_TOOLS = ['bash', 'jq'].every((tool) => spawnSync(tool, ['--version']).status === 0);
const CAN_RUN = HAS_TOOLS || process.env.CI === 'true';

/**
 * Logs every call; `gh api` answers GETs from a fixture named after the
 * path (an absent fixture is an API error), `gh pr view` prints the pull
 * request number, `gh pr list` prints the staged pull request list,
 * `gh repo view` names `main` as the default branch, and every other
 * command succeeds silently. A fixture of
 * the form `{ "fakePages": [...] }` answers as a paged list does: the first
 * page alone, every page in turn with `--paginate`, and one array of pages
 * with `--paginate --slurp`, which gh refuses alone or with `--jq`.
 */
const FAKE_GH = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "\${FAKE_DIR}/gh-calls.log"
case "$1" in
  api) ;;
  pr)
    case "$2" in
      view) echo "\${FAKE_PR_NUMBER}" ;;
      list) [ ! -f "\${FAKE_DIR}/pr-list" ] || cat "\${FAKE_DIR}/pr-list" ;;
    esac
    exit 0 ;;
  repo) [ "$2" != view ] || echo main; exit 0 ;;
  *) exit 0 ;;
esac
shift
path='' jq_filter='' method=GET paginate=false slurp=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    --jq) jq_filter="$2"; shift 2 ;;
    -X) method="$2"; shift 2 ;;
    -H | -f | -F) shift 2 ;;
    --paginate) paginate=true; shift ;;
    --slurp) slurp=true; shift ;;
    -*) shift ;;
    *) path="$1"; shift ;;
  esac
done
if [ "\${slurp}" = true ]; then
  [ "\${paginate}" = true ] || { echo 'fake gh: --paginate required when passing --slurp' >&2; exit 1; }
  [ -z "\${jq_filter}" ] || { echo 'fake gh: --slurp is not supported with --jq' >&2; exit 1; }
fi
[ "\${method}" = GET ] || { echo '{}'; exit 0; }
fixture="\${FAKE_DIR}/gh/$(printf '%s' "\${path}" | tr -c 'A-Za-z0-9._-' '_')"
[ -f "\${fixture}" ] || { echo "fake gh: no fixture for \${path}" >&2; exit 1; }
pages='.'
if jq -e 'type == "object" and has("fakePages")' "\${fixture}" > /dev/null; then
  if [ "\${paginate}" = true ]; then pages='.fakePages[]'; else pages='.fakePages[0]'; fi
fi
if [ "\${slurp}" = true ]; then jq -c "[\${pages}]" "\${fixture}"
elif [ -n "\${jq_filter}" ]; then jq -r "\${pages} | (\${jq_filter})" "\${fixture}"
else jq -c "\${pages}" "\${fixture}"
fi
`;

/**
 * Logs every call. `rev-parse HEAD:<file>` prints that file's blob from
 * FAKE_MANIFEST_BLOB or FAKE_LOCK_BLOB, any other `rev-parse` the head
 * commit. The modified files are FAKE_GIT_DIFF's, space-separated, and any a
 * fake npm pass edited since the last `checkout`: `diff --name-only` prints
 * them, and `diff --quiet -- <paths>` fails when any named path is among them.
 */
const FAKE_GIT = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "\${FAKE_DIR}/git-calls.log"
case "$1" in
  rev-parse)
    case "\${2:-}" in
      HEAD:package.json) echo "\${FAKE_MANIFEST_BLOB:-}" ;;
      HEAD:package-lock.json) echo "\${FAKE_LOCK_BLOB:-}" ;;
      *) echo "\${FAKE_HEAD_SHA}" ;;
    esac ;;
  diff)
    modified="\${FAKE_GIT_DIFF:-} $(cat "\${FAKE_DIR}/npm-edits" 2>/dev/null)"
    [ "\${2:-}" != --name-only ] || { printf '%s\\n' \${modified}; exit 0; }
    for path in "$@"; do
      case " \${modified} " in *" \${path} "*) exit 1 ;; esac
    done ;;
  checkout) rm -f "\${FAKE_DIR}/npm-edits" ;;
esac
exit 0
`;

/**
 * Logs every call and the directory it ran in, prints the staged output and
 * exits FAKE_NODE_STATUS. FAKE_NODE_MANIFEST, when set, first overwrites
 * package.json the way a script that half-wrote the manifest would. The
 * held-pin check exits FAKE_NODE_CHECK_STATUS instead, 0 by default, and 1
 * while package-lock.json holds FAKE_NODE_LOWERED_LOCK, a lockfile that moved
 * a held pin back. The audit gate copies the lockfile it judged to
 * audited-lock.
 */
const FAKE_NODE = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "\${FAKE_DIR}/node-calls.log"
printf '%s\\n' "\${PWD}" >> "\${FAKE_DIR}/node-cwd.log"
case "$*" in
  'scripts/refresh-transitive-pins.mjs --check '*)
    [ -z "\${FAKE_NODE_LOWERED_LOCK:-}" ] || [ "$(cat package-lock.json)" != "\${FAKE_NODE_LOWERED_LOCK}" ] || exit 1
    exit "\${FAKE_NODE_CHECK_STATUS:-0}" ;;
  config/check-audit.mjs) cp package-lock.json "\${FAKE_DIR}/audited-lock" 2>/dev/null ;;
esac
[ -z "\${FAKE_NODE_MANIFEST:-}" ] || printf '%s' "\${FAKE_NODE_MANIFEST}" > package.json
cat "\${FAKE_DIR}/node-output"
exit "\${FAKE_NODE_STATUS:-0}"
`;

/**
 * Logs every call; `npm install -g npm@X` records X as installed, and
 * `npm --version` reports it unless FAKE_NPM_VERSION overrides the answer.
 * An `npm audit` without `--min-release-age=` writes FAKE_NPM_UNGATED_LOCK,
 * when set, over package-lock.json, as a fix that took a younger release would;
 * one with it writes FAKE_NPM_GATED_LOCK, when set. Each pass also marks the
 * files FAKE_NPM_UNGATED_EDITS or FAKE_NPM_GATED_EDITS name as modified, as a
 * fix that wanted to raise a declared range would.
 */
const FAKE_NPM = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "\${FAKE_DIR}/npm-calls.log"
case "$1" in
  install) printf '%s' "\${3#npm@}" > "\${FAKE_DIR}/npm-installed" ;;
  --version) if [ -n "\${FAKE_NPM_VERSION:-}" ]; then echo "\${FAKE_NPM_VERSION}"; else cat "\${FAKE_DIR}/npm-installed"; fi ;;
  audit)
    case " $* " in
      *' --min-release-age='*) lock="\${FAKE_NPM_GATED_LOCK:-}" edits="\${FAKE_NPM_GATED_EDITS:-}" ;;
      *) lock="\${FAKE_NPM_UNGATED_LOCK:-}" edits="\${FAKE_NPM_UNGATED_EDITS:-}" ;;
    esac
    [ -z "\${lock}" ] || printf '%s' "\${lock}" > package-lock.json
    [ -z "\${edits}" ] || printf '%s' "\${edits}" > "\${FAKE_DIR}/npm-edits" ;;
esac
`;

/** Fields of a workflow step this suite reads. */
interface IStep {
  readonly id?: string;
  readonly name?: string;
  readonly if?: string;
  readonly 'continue-on-error'?: boolean | string;
  readonly uses?: string;
  readonly with?: Readonly<Record<string, unknown>>;
  readonly run?: string;
  readonly 'working-directory'?: string;
  readonly env?: Readonly<Record<string, string>>;
}

/** Fields of a concurrency setting this suite reads. */
interface IConcurrency {
  readonly group?: string;
  readonly 'cancel-in-progress'?: boolean | string;
  readonly queue?: string;
}

/** Fields of a workflow job this suite reads. */
interface IJob {
  readonly name?: string;
  readonly needs?: string | readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly if?: string;
  readonly 'continue-on-error'?: boolean | string;
  readonly outputs?: Readonly<Record<string, string>>;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly concurrency?: IConcurrency;
  readonly steps: readonly IStep[];
}

/** Fake answers for one step run. */
interface IRunOptions {
  readonly env: Readonly<Record<string, string>>;
  readonly gh?: Readonly<Record<string, unknown>>;
  readonly nodeOutput?: unknown;
  /** Raw text the fake `node` prints instead of the JSON of `nodeOutput`. */
  readonly nodeText?: string;
  readonly prList?: readonly unknown[];
  /** Files to place in RUNNER_TEMP before the step runs, by relative path. */
  readonly tempFiles?: Readonly<Record<string, unknown>>;
}

/** What a step run left behind. */
interface IStepRun {
  readonly status: number | null;
  readonly outputs: Readonly<Record<string, string>>;
  readonly ghCalls: readonly string[];
  readonly nodeCalls: readonly string[];
  readonly gitCalls: readonly string[];
  readonly stepSummary: string;
  readonly temp: string;
}

/** A fixture the fake gh serves as a paged list. */
interface IPaged {
  readonly fakePages: readonly unknown[];
}

/** Fields of a Dependabot `updates` entry this suite reads. */
interface IDependabotUpdate {
  readonly 'package-ecosystem': string;
  readonly cooldown?: Readonly<Record<string, unknown>>;
}

let bin = '';
let work = '';

beforeAll(() => {
  bin = mkdtempSync(join(tmpdir(), 'workflow-gates-bin-'));
  writeExecutable(join(bin, 'gh'), FAKE_GH);
  writeExecutable(join(bin, 'git'), FAKE_GIT);
  writeExecutable(join(bin, 'node'), FAKE_NODE);
  writeExecutable(join(bin, 'npm'), FAKE_NPM);
});

afterAll(() => {
  rmSync(bin, { recursive: true, force: true });
});

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'workflow-gates-'));
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

/**
 * Reads the jobs of a workflow.
 * @param file - Repository-relative workflow path.
 * @returns The workflow's jobs by id.
 */
function jobsOf(file: string): Readonly<Record<string, IJob>> {
  const workflow = parse(readFileSync(join(ROOT, file), 'utf8')) as { jobs: Record<string, IJob> };
  return workflow.jobs;
}

/**
 * Any expression that can reach a secret: the `secrets` context in any form,
 * or the `github` context other than through a property that is not `token`
 * (`toJSON(github)` holds the token too). Expression names ignore case.
 */
const SECRET_READ = /\bsecrets\b|\bgithub\b(?!\s*\.\s*(?!token\b)\w)/i;

/**
 * Reports whether a step runs the npm pin, however its path is spelled.
 * @param step - Workflow step.
 * @returns Whether it uses the pin-npm action.
 */
function usesPinNpm(step: IStep): boolean {
  return posix
    .normalize((step.uses ?? '').replace(/@.*$/, ''))
    .replace(/\/+$/, '')
    .endsWith(PIN_NPM);
}

/**
 * Lists the expressions a job evaluates: every `${{ }}` body in the job and
 * the workflow env it inherits, plus `if:` conditions, which may omit braces.
 * @param workflowEnv - The workflow-level env.
 * @param job - Workflow job.
 * @returns The expression bodies.
 */
function expressionsOf(workflowEnv: unknown, job: IJob): string[] {
  const braced = [...JSON.stringify([workflowEnv, job]).matchAll(/\$\{\{(.*?)\}\}/g)].map(([, body]) => body ?? '');
  const conditions = [job.if, ...(job.steps ?? []).map((step) => step.if)];
  return [...braced, ...conditions.filter((condition) => condition !== undefined)];
}

/**
 * Lists every job that runs the npm pin, in every workflow file of a folder.
 * @param dir - Folder of workflow files.
 * @returns Each pinned job as `file:job`, with whether it reads a secret.
 */
function pinnedJobs(dir: string): { job: string; readsSecret: boolean }[] {
  return readdirSync(dir)
    .filter((name) => /\.ya?ml$/.test(name))
    .flatMap((name) => {
      const workflow = parse(readFileSync(join(dir, name), 'utf8')) as { env?: unknown; jobs: Record<string, IJob> };
      return Object.entries(workflow.jobs)
        .filter(([, job]) => (job.steps ?? []).some(usesPinNpm))
        .map(([id, job]) => ({
          job: `${name}:${id}`,
          readsSecret: expressionsOf(workflow.env, job).some((expression) => SECRET_READ.test(expression)),
        }));
    });
}

/** The head a run's trigger carried: the commit its event was about. */
const TRIGGER_HEAD = /github\.event\.(?:workflow_run\.head_sha|pull_request\.head\.sha)/i;

/**
 * Reports whether a step leaves a pull request that has moved on to a later
 * run: it compares the head its trigger carried with another commit.
 * @param step - Workflow step.
 * @returns Whether the step can skip the current head as a stale one.
 */
function dropsMovedHeads(step: IStep): boolean {
  return Object.entries(step.env ?? {})
    .filter(([, value]) => TRIGGER_HEAD.test(String(value)))
    .some(([name]) => new RegExp(`!=\\s*"\\$\\{${name}\\}"|"\\$\\{${name}\\}"\\s*!=`).test(step.run ?? ''));
}

/**
 * Lists every job, in every workflow file of a folder, that waits on a lock
 * and leaves a moved head to a later run.
 * @param dir - Folder of workflow files.
 * @returns Each such job as `file:job`, with the lock it waits on.
 */
function headDroppingLocks(dir: string): { job: string; concurrency: unknown }[] {
  return readdirSync(dir)
    .filter((name) => /\.ya?ml$/.test(name))
    .flatMap((name) => {
      const workflow = parse(readFileSync(join(dir, name), 'utf8')) as { concurrency?: unknown; jobs: Record<string, IJob> };
      return Object.entries(workflow.jobs)
        .filter(([, job]) => (job.steps ?? []).some(dropsMovedHeads))
        .map(([id, job]) => ({ job: `${name}:${id}`, concurrency: job.concurrency ?? workflow.concurrency }))
        .filter(({ concurrency }) => concurrency !== undefined);
    });
}

/**
 * Lists every action definition in a repository, wherever it sits: a
 * workflow may run a local action from any `./path`, not only `.github/`.
 * @param root - Repository root.
 * @returns Each `action.yml` or `action.yaml`, tracked or not yet added.
 */
function actionFiles(root: string): string[] {
  const listed = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root,
    encoding: 'utf8',
  });
  if (listed.status !== 0) throw new Error(`git ls-files failed in ${root}: ${listed.stderr}`);
  return listed.stdout.split('\0').filter((file) => /(^|\/)action\.ya?ml$/.test(file));
}

/**
 * Lists the action definitions that run the npm pin as one of their steps.
 * @param root - Repository root.
 * @returns Each nesting action's path.
 */
function nestedPins(root: string): string[] {
  return actionFiles(root).filter((file) => {
    const action = parse(readFileSync(join(root, file), 'utf8')) as { runs?: { steps?: IStep[] } };
    return (action.runs?.steps ?? []).some(usesPinNpm);
  });
}

/**
 * Finds a step by id.
 * @param file - Repository-relative workflow path.
 * @param job - Job id.
 * @param id - Step id.
 * @returns The step.
 */
function stepOf(file: string, job: string, id: string): IStep {
  const step = jobsOf(file)[job]?.steps.find((candidate) => candidate.id === id);
  if (step === undefined) throw new Error(`${file}: no step ${job}.${id}`);
  return step;
}

/**
 * Maps a `gh api` path to its fixture file name, as the fake does.
 * @param path - API path.
 * @returns The fixture file name.
 */
function fixtureName(path: string): string {
  return path.replace(/[^A-Za-z0-9._-]/g, '_');
}

/**
 * Writes an executable file.
 * @param path - Destination.
 * @param text - Contents.
 */
function writeExecutable(path: string, text: string): void {
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}

/**
 * Writes the fixtures the fakes answer from for one run.
 * @param options - Fixtures to serve.
 */
function stageFixtures(options: IRunOptions): void {
  mkdirSync(join(work, 'gh'), { recursive: true });
  for (const [path, value] of Object.entries(options.gh ?? {})) {
    writeFileSync(join(work, 'gh', fixtureName(path)), JSON.stringify(value));
  }
  writeFileSync(join(work, 'node-output'), options.nodeText ?? JSON.stringify(options.nodeOutput ?? null));
  if (options.prList !== undefined) writeFileSync(join(work, 'pr-list'), JSON.stringify(options.prList));
}

/**
 * Parses a GITHUB_OUTPUT file, including `name<<DELIMITER` blocks.
 * @param text - File contents.
 * @returns The outputs by name.
 */
function parseOutputs(text: string): Record<string, string> {
  const outputs: Record<string, string> = {};
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const block = /^([^=<]+)<<(.+)$/.exec(line);
    if (block?.[1] !== undefined && block[2] !== undefined) {
      const end = lines.indexOf(block[2], index + 1);
      outputs[block[1]] = lines.slice(index + 1, end).join('\n');
      index = end;
    } else if (line.includes('=')) {
      outputs[line.slice(0, line.indexOf('='))] = line.slice(line.indexOf('=') + 1);
    }
  }
  return outputs;
}

/**
 * Runs a step script the way Actions runs a `shell: bash` step.
 * @param step - The workflow step.
 * @param options - Step environment and fake answers.
 * @returns Exit status, outputs and the `gh` calls made.
 */
function runStep(step: IStep, options: IRunOptions): IStepRun {
  stageFixtures(options);
  const temp = join(work, 'runner-temp');
  mkdirSync(temp, { recursive: true });
  for (const [name, value] of Object.entries(options.tempFiles ?? {})) {
    mkdirSync(dirname(join(temp, name)), { recursive: true });
    writeFileSync(join(temp, name), JSON.stringify(value));
  }
  const outputFile = join(work, 'github-output');
  writeFileSync(outputFile, '');
  const summaryFile = join(work, 'step-summary');
  writeFileSync(summaryFile, '');
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run ?? 'exit 99'], {
    cwd: work,
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      FAKE_DIR: work,
      FAKE_PR_NUMBER: '42',
      FAKE_HEAD_SHA: HEAD_SHA,
      GITHUB_REPOSITORY: REPO,
      GITHUB_RUN_ID: '1',
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
      RUNNER_TEMP: temp,
      ...options.env,
    },
    timeout: 20_000,
  });
  return {
    status: result.status,
    outputs: parseOutputs(readFileSync(outputFile, 'utf8')),
    ghCalls: callsLogged('gh'),
    nodeCalls: callsLogged('node'),
    gitCalls: callsLogged('git'),
    stepSummary: readFileSync(summaryFile, 'utf8'),
    temp,
  };
}

/**
 * Reads the calls one fake logged during the current run.
 * @param fake - The fake's command name.
 * @returns One entry per call, oldest first.
 */
function callsLogged(fake: string): string[] {
  const log = join(work, `${fake}-calls.log`);
  return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
}

/**
 * The held-pin check a step runs against the committed lockfile, which
 * still records a held release an earlier step removed.
 * @param run - The step run.
 * @returns The node call, as the fake logs it.
 */
function heldCheck(run: IStepRun): string {
  return `scripts/refresh-transitive-pins.mjs --check ${run.temp}/before.json ${run.temp}/pins.json`;
}

/**
 * Builds a ruleset as GET /repos/{owner}/{repo}/rulesets/{id} returns it.
 * @param overrides - Fields to replace.
 * @returns The ruleset.
 */
function ruleset(overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return { enforcement: 'active', bypass_actors: [], rules: [{ type: 'update' }], ...overrides };
}

/**
 * Builds a Dependabot commit as the pull-request commits API returns it.
 * @param sha - Commit SHA.
 * @param message - Commit message.
 * @returns The commit.
 */
function dependabotCommit(sha: string, message: string): Record<string, unknown> {
  return {
    sha,
    author: { login: 'dependabot[bot]' },
    committer: { login: 'web-flow' },
    parents: [{ sha: 'b'.repeat(40) }],
    commit: {
      message,
      author: { email: DEPENDABOT_EMAIL },
      verification: { verified: true, reason: 'valid' },
    },
  };
}

/**
 * Reads the update entries of the Dependabot config.
 * @returns Each entry under `updates` in `.github/dependabot.yml`.
 */
function dependabotUpdates(): readonly IDependabotUpdate[] {
  const config = readFileSync(join(ROOT, '.github/dependabot.yml'), 'utf8');
  return (parse(config) as { updates: IDependabotUpdate[] }).updates;
}

describe.skipIf(!CAN_RUN)('lockfile refresh summary', () => {
  const step = stepOf(REFRESH, 'refresh', 'summary');

  it('publishes the major count of a complete summary', () => {
    const majorBumps = [{ name: 'typescript' }, { name: 'vitest' }];
    const nodeOutput = { title: TITLE, body: BODY, majorBumps };

    const run = runStep(step, { env: {}, nodeOutput });

    expect(run.status).toBe(0);
    expect(run.outputs).toMatchObject({ title: TITLE, majors: '2', body: BODY });
  });

  it.each([
    ['majorBumps is missing', { title: TITLE, body: BODY }],
    ['majorBumps is null', { title: TITLE, body: BODY, majorBumps: null }],
    ['majorBumps is an object', { title: TITLE, body: BODY, majorBumps: { typescript: '7.0.0' } }],
    ['the title is missing', { body: BODY, majorBumps: [] }],
    ['the body is empty', { title: TITLE, body: '', majorBumps: [] }],
  ])('fails before publishing anything when %s', (_case, nodeOutput) => {
    const run = runStep(step, { env: {}, nodeOutput });

    expect(run.status).not.toBe(0);
    expect(run.outputs).toEqual({});
  });
});

describe.skipIf(!CAN_RUN)('lockfile refresh push lock', () => {
  const step = stepOf(REFRESH, 'refresh', 'lock');
  const rulesPath = `repos/${REPO}/rules/branches/${BRANCH}`;
  const env = { BRANCH, GH_TOKEN: 'token' };

  it('is proven by an active update rule nobody may bypass', () => {
    const gh = { [rulesPath]: [{ type: 'update', ruleset_id: 7 }], [`repos/${REPO}/rulesets/7`]: ruleset() };

    const run = runStep(step, { env, gh });

    expect(run.status).toBe(0);
    expect(run.outputs.locked).toBe('true');
  });

  it('needs only one strict ruleset when several restrict updates', () => {
    const gh = {
      [rulesPath]: [
        { type: 'update', ruleset_id: 7 },
        { type: 'update', ruleset_id: 8 },
      ],
      [`repos/${REPO}/rulesets/7`]: ruleset({ bypass_actors: [{ actor_type: 'RepositoryRole' }] }),
      [`repos/${REPO}/rulesets/8`]: ruleset(),
    };

    expect(runStep(step, { env, gh }).outputs.locked).toBe('true');
  });

  it.each([
    ['the rules cannot be read', {}],
    ['no rule applies', { [rulesPath]: [] }],
    ['only other rules apply', { [rulesPath]: [{ type: 'deletion', ruleset_id: 7 }] }],
    [
      'the ruleset has a bypass actor',
      {
        [rulesPath]: [{ type: 'update', ruleset_id: 7 }],
        [`repos/${REPO}/rulesets/7`]: ruleset({ bypass_actors: [{ actor_type: 'RepositoryRole' }] }),
      },
    ],
    [
      'the token cannot see the bypass list',
      {
        [rulesPath]: [{ type: 'update', ruleset_id: 7 }],
        [`repos/${REPO}/rulesets/7`]: { enforcement: 'active', rules: [{ type: 'update' }] },
      },
    ],
    [
      'the ruleset only evaluates',
      {
        [rulesPath]: [{ type: 'update', ruleset_id: 7 }],
        [`repos/${REPO}/rulesets/7`]: ruleset({ enforcement: 'evaluate' }),
      },
    ],
    [
      'the ruleset no longer restricts updates',
      {
        [rulesPath]: [{ type: 'update', ruleset_id: 7 }],
        [`repos/${REPO}/rulesets/7`]: ruleset({ rules: [{ type: 'deletion' }] }),
      },
    ],
    ['the ruleset cannot be read', { [rulesPath]: [{ type: 'update', ruleset_id: 7 }] }],
  ])('is not proven when %s', (_case, gh) => {
    const run = runStep(step, { env, gh });

    expect(run.status).toBe(0);
    expect(run.outputs.locked).toBe('false');
    expect(run.outputs.why).not.toBe('');
  });
});

describe.skipIf(!CAN_RUN)('lockfile refresh arming', () => {
  const step = stepOf(REFRESH, 'refresh', 'pr');
  const env = { BRANCH, GH_TOKEN: 'token', TITLE, BODY, MAJORS: '0', REQUIRES_REVIEW: 'false', UNGATED_FIX: 'false', LOCK_WHY: '' };
  const armed = (calls: readonly string[]): boolean => calls.some((call) => call.startsWith('pr merge'));
  const labelled = (calls: readonly string[]): boolean =>
    calls.some((call) => call.includes(`repos/${REPO}/issues/42/labels`));

  it('arms the exact head when the branch is proven push-locked', () => {
    const run = runStep(step, { env: { ...env, LOCKED: 'true' } });

    expect(run.status).toBe(0);
    expect(run.ghCalls).toContain(`pr merge ${BRANCH} --repo ${REPO} --auto --squash --match-head-commit ${HEAD_SHA}`);
  });

  it.each([
    ['not proven', 'false'],
    ['unreported', ''],
  ])('labels and fails without arming when the lock is %s', (_case, locked) => {
    const run = runStep(step, { env: { ...env, LOCKED: locked } });

    expect(run.status).toBe(1);
    expect(labelled(run.ghCalls)).toBe(true);
    expect(armed(run.ghCalls)).toBe(false);
  });

  it.each([
    ['proven', 'true'],
    ['not proven', 'false'],
    ['unreported', ''],
  ])('labels a refresh that crosses a major without arming when the lock is %s', (_case, locked) => {
    const run = runStep(step, { env: { ...env, MAJORS: '2', LOCKED: locked } });

    expect(run.status).toBe(0);
    expect(labelled(run.ghCalls)).toBe(true);
    expect(armed(run.ghCalls)).toBe(false);
  });

  it('labels a refresh whose override floors need review without arming it', () => {
    const run = runStep(step, { env: { ...env, REQUIRES_REVIEW: 'true', LOCKED: 'true' } });

    expect(run.status).toBe(0);
    expect(labelled(run.ghCalls)).toBe(true);
    expect(armed(run.ghCalls)).toBe(false);
  });

  it.each([
    ['missing', ''],
    ['not a boolean', 'yes'],
  ])('opens nothing when the review decision is %s', (_case, requiresReview) => {
    const run = runStep(step, { env: { ...env, REQUIRES_REVIEW: requiresReview, LOCKED: 'true' } });

    expect(run.status).toBe(1);
    expect(run.ghCalls).toEqual([]);
    expect(run.gitCalls).toEqual([]);
  });

  it('labels a refresh whose audit fix took a release younger than the window without arming it', () => {
    const run = runStep(step, { env: { ...env, UNGATED_FIX: 'true', LOCKED: 'true' } });

    expect(run.status).toBe(0);
    expect(labelled(run.ghCalls)).toBe(true);
    expect(armed(run.ghCalls)).toBe(false);
  });

  it.each([
    ['missing', ''],
    ['not a boolean', 'yes'],
  ])('opens nothing when the audit-fix verdict is %s', (_case, ungatedFix) => {
    const run = runStep(step, { env: { ...env, UNGATED_FIX: ungatedFix, LOCKED: 'true' } });

    expect(run.status).toBe(1);
    expect(run.ghCalls).toEqual([]);
    expect(run.gitCalls).toEqual([]);
  });
});

describe.skipIf(!CAN_RUN)('lockfile refresh behind main', () => {
  const step = stepOf(REFRESH, 'behind', 'stale');
  const env = { GH_TOKEN: 'token' };
  const older = { number: 7, sha: 'c'.repeat(40) };
  const newer = { number: 8, sha: 'd'.repeat(40) };

  /**
   * Builds an open refresh pull request as `gh pr list --json` returns it.
   * @param pr - Its number and head commit.
   * @param pr.number - Pull request number.
   * @param pr.sha - Head commit.
   * @param overrides - Fields to replace.
   * @returns The listed pull request.
   */
  function listed(
    pr: { readonly number: number; readonly sha: string },
    overrides: Readonly<Record<string, unknown>> = {},
  ): Record<string, unknown> {
    const base = { number: pr.number, headRefName: `chore/lockfile-refresh-${String(pr.number)}`, headRefOid: pr.sha };
    return { ...base, isCrossRepository: false, ...overrides };
  }

  /**
   * Answers the comparison of a pull request's head with main.
   * @param pr - Its head commit.
   * @param pr.sha - Head commit.
   * @param commits - How many commits main is ahead.
   * @returns The `gh api` fixture.
   */
  function behindBy(pr: { readonly sha: string }, commits: number): Record<string, unknown> {
    return { [`repos/${REPO}/compare/main...${pr.sha}`]: { behind_by: commits } };
  }

  it.each([
    ['regenerates a refresh main has moved past', [listed(older)], behindBy(older, 2), 'true'],
    ['leaves a refresh that is up to date', [listed(older)], behindBy(older, 0), 'false'],
    ['does nothing when no refresh is open', [], {}, 'false'],
    ['skips a comparison it cannot read', [listed(older)], {}, 'false'],
    ['still regenerates when another refresh is behind', [listed(older), listed(newer)], behindBy(newer, 1), 'true'],
  ])('%s', (_case, prList, gh, stale) => {
    const run = runStep(step, { env, gh, prList });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual({ stale });
  });

  it.each([
    ['a fork', { isCrossRepository: true }],
    ['another branch', { headRefName: 'dependabot/npm_and_yarn/katex-0.18.10' }],
  ])('never regenerates for a pull request from %s', (_case, overrides) => {
    const run = runStep(step, { env, gh: behindBy(older, 2), prList: [listed(older, overrides)] });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual({ stale: 'false' });
    expect(run.ghCalls.filter((call) => call.startsWith('api '))).toEqual([]);
  });
});

describe('lockfile refresh four-hourly advisory watch', () => {
  const WATCH = '23 */4 * * *';
  const workflow = parse(readFileSync(join(ROOT, REFRESH), 'utf8')) as {
    on: { schedule: { cron: string }[] };
    jobs: Record<string, IJob & { permissions?: unknown; outputs?: Record<string, string> }>;
  };

  it('schedules the watch and gates the refresh on a red audit for that trigger alone', () => {
    const refresh = workflow.jobs.refresh;

    expect(workflow.on.schedule.map((entry) => entry.cron)).toEqual(['0 5 * * 4', WATCH]);
    expect(refresh?.needs).toEqual(['behind', 'advisory']);
    expect(refresh?.if).toContain('!cancelled()');
    expect(refresh?.if).toContain(`(github.event.schedule != '${WATCH}' || needs.advisory.outputs.red == 'true')`);
    expect(stepOf(REFRESH, 'refresh', 'same').if).toContain(`github.event.schedule == '${WATCH}'`);
  });

  it('runs the advisory job with the workflow token only, and only for the issue', () => {
    const advisory = workflow.jobs.advisory;

    expect(advisory?.permissions).toEqual({ contents: 'read', issues: 'write' });
    expect(advisory?.outputs).toEqual({ red: '${{ steps.audit.outputs.red }}' });
    expect(JSON.stringify(advisory)).not.toMatch(/secrets\./);
    const tokened = (advisory?.steps ?? []).filter((step) => step.env?.GH_TOKEN !== undefined);
    expect(tokened.map((step) => step.name)).toEqual(['Track unresolved advisories in an issue']);
  });

  it('prunes only on the weekly or a dispatched run', () => {
    expect(stepOf(REFRESH, 'refresh', 'prune').if).toBe(
      "github.event.schedule == '0 5 * * 4' || github.event_name == 'workflow_dispatch'",
    );
  });

  it('keeps every token out of the steps that edit the tree', () => {
    for (const id of ['prune', 'floors']) {
      expect(JSON.stringify(stepOf(REFRESH, 'refresh', id))).not.toMatch(/secrets\.|github\.token/);
    }
  });
});

describe.skipIf(!CAN_RUN)('lockfile refresh advisory audit', () => {
  const step = stepOf(REFRESH, 'advisory', 'audit');

  it.each([
    ['clean', '0', 'false'],
    ['in violation', '1', 'true'],
  ])('reports main as red only when its audit is %s', (_case, status, red) => {
    const run = runStep(step, { env: { FAKE_NODE_STATUS: status } });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual({ red });
    expect(run.nodeCalls).toEqual(['config/check-audit.mjs']);
  });

  it('fails without a verdict when npm audit cannot produce a report', () => {
    const run = runStep(step, { env: { FAKE_NODE_STATUS: '2' } });

    expect(run.status).toBe(1);
    expect(run.outputs).toEqual({});
  });
});

describe.skipIf(!CAN_RUN)('lockfile refresh advisory plan', () => {
  const step = stepOf(REFRESH, 'advisory', 'plan');
  const plan = {
    floors: [{ package: 're2js', floor: '^2.8.7', kind: 'in-line', ghsas: ['GHSA-gg6h-894w-4m9c'] }],
    rejections: [{ package: 'foo', reason: 'no-fixed-release', ghsas: ['GHSA-x'] }],
  };

  it('plans read-only and reports every floor and rejection', () => {
    const run = runStep(step, { env: {}, nodeOutput: plan });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual({ planned: 'true' });
    expect(run.nodeCalls).toEqual(['scripts/plan-override-floors.mjs --apply']);
    expect(run.stepSummary).toContain('- re2js: ^2.8.7 (in-line) for GHSA-gg6h-894w-4m9c');
    expect(run.stepSummary).toContain('- foo: rejected (no-fixed-release) for GHSA-x');
  });

  it('prints the dependent detail on a refused floor', () => {
    const detailed = {
      ...plan,
      rejections: [{
        package: 'foo',
        reason: 'dependent-excludes-floor',
        ghsas: ['GHSA-x'],
        detail: 'tool@1.0.0 declares ^1.0.0 but resolves pkg@2.0.0',
      }],
    };
    const run = runStep(step, { env: {}, nodeOutput: detailed });

    expect(run.status).toBe(0);
    expect(run.stepSummary).toContain(
      '- foo: rejected (dependent-excludes-floor) — tool@1.0.0 declares ^1.0.0 but resolves pkg@2.0.0 for GHSA-x',
    );
  });

  it.each([
    ['the planner fails', { FAKE_NODE_STATUS: '1' }, plan],
    ['the plan lacks its rejections', {}, { floors: [] }],
  ])('leaves the issue alone when %s', (_case, env, nodeOutput) => {
    const run = runStep(step, { env, nodeOutput });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual({ planned: 'false' });
  });
});

describe.skipIf(!CAN_RUN)('lockfile refresh advisory issue', () => {
  const step = stepOf(REFRESH, 'advisory', 'issue');
  const listPath = `repos/${REPO}/issues?state=open&labels=blocked-by-advisory&per_page=100`;
  const tracking = { number: 9, title: 'Unresolved dependency advisories', user: { login: 'github-actions[bot]' } };
  const rejected = { floors: [], rejections: [{ package: 'foo', reason: 'no-fixed-release', ghsas: ['GHSA-x'] }] };
  const writes = (calls: readonly string[]): string[] => calls.filter((call) => /^(api -X|label create)/.test(call));

  it('closes the tracking issue once main audits clean', () => {
    const run = runStep(step, { env: { GH_TOKEN: 'token', RED: 'false' }, gh: { [listPath]: [tracking] } });

    expect(run.status).toBe(0);
    expect(run.ghCalls.some((call) => call.startsWith(`api -X POST repos/${REPO}/issues/9/comments`))).toBe(true);
    expect(run.ghCalls).toContain(`api -X PATCH repos/${REPO}/issues/9 -f state=closed -f state_reason=completed`);
  });

  it('writes nothing when main is clean and no tracking issue is open', () => {
    const run = runStep(step, { env: { GH_TOKEN: 'token', RED: 'false' }, gh: { [listPath]: [] } });

    expect(run.status).toBe(0);
    expect(writes(run.ghCalls)).toEqual([]);
  });

  it('opens a labelled issue listing each advisory no floor can clear', () => {
    const run = runStep(step, {
      env: { GH_TOKEN: 'token', RED: 'true' },
      gh: { [listPath]: [] },
      tempFiles: { 'plan.json': rejected },
    });

    expect(run.status).toBe(0);
    expect(run.ghCalls.some((call) => call.startsWith('label create blocked-by-advisory'))).toBe(true);
    const opened = run.ghCalls.join('\n');
    expect(opened).toContain(`api -X POST repos/${REPO}/issues -f title=Unresolved dependency advisories`);
    expect(opened).toContain('| `foo` | GHSA-x | no-fixed-release |');
    expect(opened).toContain('-f labels[]=blocked-by-advisory');
  });

  it('renders the dependent detail in the issue row', () => {
    const detailed = {
      floors: [],
      rejections: [{
        package: 'foo',
        reason: 'dependent-excludes-floor',
        ghsas: ['GHSA-x'],
        detail: 'tool@1.0.0 declares ^1.0.0 but resolves pkg@2.0.0',
      }],
    };
    const run = runStep(step, {
      env: { GH_TOKEN: 'token', RED: 'true' },
      gh: { [listPath]: [] },
      tempFiles: { 'plan.json': detailed },
    });

    expect(run.status).toBe(0);
    expect(run.ghCalls.join('\n')).toContain(
      '| `foo` | GHSA-x | dependent-excludes-floor — tool@1.0.0 declares ^1.0.0 but resolves pkg@2.0.0 |',
    );
  });

  it('updates the open tracking issue instead of opening another', () => {
    const run = runStep(step, {
      env: { GH_TOKEN: 'token', RED: 'true' },
      gh: { [listPath]: [tracking] },
      tempFiles: { 'plan.json': rejected },
    });

    expect(run.status).toBe(0);
    expect(run.ghCalls.some((call) => call.startsWith(`api -X PATCH repos/${REPO}/issues/9 -f body=`))).toBe(true);
    expect(run.ghCalls.some((call) => call.startsWith(`api -X POST repos/${REPO}/issues `))).toBe(false);
  });

  it.each([
    ['a pull request', { ...tracking, pull_request: {} }],
    ['a human', { ...tracking, user: { login: 'someone' } }],
    ['another title', { ...tracking, title: 'Something else' }],
  ])('never edits or closes an item opened by %s', (_case, item) => {
    const clean = runStep(step, { env: { GH_TOKEN: 'token', RED: 'false' }, gh: { [listPath]: [item] } });
    expect(writes(clean.ghCalls)).toEqual([]);

    const red = runStep(step, {
      env: { GH_TOKEN: 'token', RED: 'true' },
      gh: { [listPath]: [item] },
      tempFiles: { 'plan.json': rejected },
    });
    expect(red.ghCalls.some((call) => call.includes(`issues/${String(item.number)}`))).toBe(false);
  });

  it('writes nothing while every advisory on a red main has a floor the refresh merges itself', () => {
    const run = runStep(step, {
      env: { GH_TOKEN: 'token', RED: 'true' },
      gh: { [listPath]: [] },
      tempFiles: { 'plan.json': { floors: [{ package: 're2js' }], rejections: [], requiresReview: false } },
    });

    expect(run.status).toBe(0);
    expect(writes(run.ghCalls)).toEqual([]);
  });

  it.each([
    ['a review', true],
    ['an unstated review', undefined],
  ])('opens a labelled issue when every advisory has a floor needing %s and none is open', (_case, requiresReview) => {
    const run = runStep(step, {
      env: { GH_TOKEN: 'token', RED: 'true' },
      gh: { [listPath]: [] },
      tempFiles: { 'plan.json': { floors: [{ package: 'glob' }], rejections: [], requiresReview } },
    });

    expect(run.status).toBe(0);
    expect(run.ghCalls.some((call) => call.startsWith('label create blocked-by-advisory'))).toBe(true);
    const opened = run.ghCalls.join('\n');
    expect(opened).toContain(`api -X POST repos/${REPO}/issues -f title=Unresolved dependency advisories`);
    expect(opened).toContain('-f labels[]=blocked-by-advisory');
    expect(opened).toContain('Every advisory now has an `overrides` floor');
    expect(opened).toContain('labelled `needs-manual-review` and waits for a maintainer');
    expect(opened).not.toContain('| Package |');
  });

  it.each([
    ['no review', false, 'no floor needs review; the lockfile refresh pull request carries them, and is held for a maintainer only if another change'],
    ['a review', true, 'labelled `needs-manual-review` and waits for a maintainer'],
    ['an unstated review', undefined, 'labelled `needs-manual-review` and waits for a maintainer'],
  ])('replaces the open issue\'s rejection table, keeping it open, once every advisory has a floor needing %s', (_case, requiresReview, status) => {
    const run = runStep(step, {
      env: { GH_TOKEN: 'token', RED: 'true' },
      gh: { [listPath]: [tracking] },
      tempFiles: { 'plan.json': { floors: [{ package: 're2js' }], rejections: [], requiresReview } },
    });

    expect(run.status).toBe(0);
    const patched = writes(run.ghCalls);
    expect(patched).toEqual([expect.stringMatching(new RegExp(`^api -X PATCH repos/${REPO}/issues/9 -f body=`))]);
    expect(patched[0]).toContain('Every advisory now has an `overrides` floor');
    expect(patched[0]).toContain(status);
    expect(patched[0]).not.toContain('| Package |');
  });
});

describe.skipIf(!CAN_RUN)('lockfile refresh release-age window', () => {
  const pins = stepOf(REFRESH, 'refresh', 'pins');
  const auditFix = stepOf(REFRESH, 'refresh', 'audit_fix');
  const gatedFix = `audit fix --package-lock-only --ignore-scripts --min-release-age=${MIN_RELEASE_AGE_DAYS} --min-release-age-exclude=${ALWAYS_AGE_EXEMPT}`;
  const ungatedFix = 'audit fix --package-lock-only --ignore-scripts';
  const LOCK = '{"lockfileVersion":3}';
  const YOUNGER = '{"lockfileVersion":3,"younger":true}';
  const FIXED = '{"lockfileVersion":3,"fixed":true}';
  const COMMITTED = { lockfileVersion: 3, committed: true };

  /**
   * Runs the audit-fix step over a fixture lockfile and manifest, after
   * earlier steps moved the lockfile on from the committed one.
   * @param env - Step environment.
   * @returns The run, the lockfile it left behind and the one the audit gate
   * judged, if the gate ran.
   */
  function fixAudit(env: Readonly<Record<string, string>>): { run: IStepRun; lock: string; audited?: string } {
    writeFileSync(join(work, 'package-lock.json'), LOCK);
    writeFileSync(join(work, 'package.json'), '{}');
    const run = runStep(auditFix, { env, tempFiles: { 'before.json': COMMITTED } });
    const audited = join(work, 'audited-lock');
    return {
      run,
      lock: readFileSync(join(work, 'package-lock.json'), 'utf8'),
      audited: existsSync(audited) ? readFileSync(audited, 'utf8') : undefined,
    };
  }

  it('checks out full history, so the lockfile from before the window can be read', () => {
    const checkout = jobsOf(REFRESH).refresh?.steps.find((step) => step.uses?.startsWith('actions/checkout@') === true);

    expect(checkout?.with?.['fetch-depth']).toBe(0);
  });

  it('refreshes the pins through the planner alone and reports what it regenerated, held and deferred', () => {
    const run = runStep(pins, { env: {}, nodeOutput: { aged: HEAD_SHA, named: 2, held: ['katex', 'semver'], deferred: ['p'] } });

    expect(run.status).toBe(0);
    expect(run.nodeCalls).toEqual(['scripts/refresh-transitive-pins.mjs']);
    expect(callsLogged('npm')).toEqual([]);
    expect(run.stepSummary).toBe(
      [
        `- 2 package(s) regenerated against the lockfile at ${HEAD_SHA}`,
        '- katex: held, locked inside the release-age window',
        '- semver: held, locked inside the release-age window',
        '- p: not regenerated, its new release would move a held pin back',
        '',
      ].join('\n'),
    );
  });

  it.each([
    ['the planner fails', { FAKE_NODE_STATUS: '1' }, { aged: HEAD_SHA, named: 0, held: [], deferred: [] }],
    ['its report lacks the held list', {}, { aged: HEAD_SHA, named: 0, deferred: [] }],
    ['its report lacks the deferred list', {}, { aged: HEAD_SHA, named: 0, held: [] }],
    ['its report lacks the aged commit', {}, { named: 0, held: [], deferred: [] }],
    ['its report lacks the regenerated count', {}, { aged: HEAD_SHA, held: [], deferred: [] }],
  ])('fails the run when %s', (_case, env, nodeOutput) => {
    expect(runStep(pins, { env, nodeOutput }).status).not.toBe(0);
  });

  it('names the shared window and exemption wherever the workflow gates npm', () => {
    const text = readFileSync(join(ROOT, REFRESH), 'utf8');
    const values = (flag: string): Set<string> =>
      new Set([...text.matchAll(new RegExp(`${flag}=([\\w@/.-]+)`, 'g'))].map(([, value = '']) => value));

    expect(values('--min-release-age')).toEqual(new Set([String(MIN_RELEASE_AGE_DAYS)]));
    expect(values('--min-release-age-exclude')).toEqual(new Set([ALWAYS_AGE_EXEMPT]));
  });

  it('gates every lockfile write in the refresh job except the one reviewed retry', () => {
    const writes = (jobsOf(REFRESH).refresh?.steps ?? [])
      .flatMap((step) => (step.run ?? '').split('\n'))
      .map((line) => line.trim())
      .filter((line) => !/^(?:#|echo\b)/.test(line) && /\bnpm\s+(?:update|install|i|audit\s+fix)\b/.test(line));
    const ungated = writes.filter((line) => !line.includes(`--min-release-age=${MIN_RELEASE_AGE_DAYS}`));

    expect(writes).toContain(`if ! npm ${gatedFix}; then`);
    expect(ungated).toEqual([`if ! npm ${ungatedFix}; then`]);
  });

  it('checks every held pin against the committed lockfile, which no step rewrites', () => {
    const steps = jobsOf(REFRESH).refresh?.steps ?? [];
    const lines = steps.flatMap((step) => (step.run ?? '').split('\n')).map((line) => line.trim());
    const committed = `"\${RUNNER_TEMP}/before.json"`;
    const baselines = lines.flatMap((line) =>
      [...line.matchAll(/refresh-transitive-pins\.mjs --check (\S+)/g)].map(([, path = '']) => path),
    );
    const capture = `cp package-lock.json ${committed}`;
    const captured = steps.findIndex((step) => step.run?.includes(capture) === true);

    expect(baselines).toEqual([committed, committed, committed]);
    expect(lines.filter((line) => /(?:\b(?:cp|mv)\s+\S+\s+|>\s*)"\$\{RUNNER_TEMP\}\/before\.json"/.test(line))).toEqual([capture]);
    expect(captured).toBeGreaterThan(-1);
    expect(captured).toBeLessThan(steps.findIndex((step) => step.id === 'pins'));
  });

  it('stops after the gated fix when the audit gate passes', () => {
    const { run, lock } = fixAudit({});

    expect(run.status).toBe(0);
    expect(callsLogged('npm')).toEqual([gatedFix]);
    expect(run.nodeCalls).toEqual([heldCheck(run), 'config/check-audit.mjs']);
    expect(run.outputs).toEqual({ ungated_fix: 'false' });
    expect(lock).toBe(LOCK);
  });

  it('keeps a gated fix that leaves every held pin in place', () => {
    const { run, lock } = fixAudit({ FAKE_NPM_GATED_LOCK: FIXED });

    expect(run.status).toBe(0);
    expect(lock).toBe(FIXED);
  });

  it('discards a gated fix that moves a held pin back, before the audit gate judges the tree', () => {
    const { run, lock, audited } = fixAudit({ FAKE_NPM_GATED_LOCK: FIXED, FAKE_NODE_LOWERED_LOCK: FIXED });

    expect(run.status).toBe(0);
    expect(run.nodeCalls).toEqual([heldCheck(run), 'config/check-audit.mjs']);
    expect(run.outputs).toEqual({ ungated_fix: 'false' });
    expect(lock).toBe(LOCK);
    expect(audited).toBe(LOCK);
  });

  it('discards a gated fix that could not be checked', () => {
    const { run, lock, audited } = fixAudit({ FAKE_NPM_GATED_LOCK: FIXED, FAKE_NODE_CHECK_STATUS: '1' });

    expect(run.status).toBe(0);
    expect(lock).toBe(LOCK);
    expect(audited).toBe(LOCK);
  });

  it('retries without the window while an advisory blocks, and reports a fix that took a younger release', () => {
    const { run, lock } = fixAudit({ FAKE_NODE_STATUS: '1', FAKE_NPM_UNGATED_LOCK: YOUNGER });

    expect(run.status).toBe(0);
    expect(callsLogged('npm')).toEqual([gatedFix, ungatedFix]);
    expect(run.outputs).toEqual({ ungated_fix: 'true' });
    expect(lock).toBe(YOUNGER);
  });

  it('reports no ungated fix when the retry changes nothing', () => {
    const { run, lock } = fixAudit({ FAKE_NODE_STATUS: '1' });

    expect(callsLogged('npm')).toEqual([gatedFix, ungatedFix]);
    expect(run.outputs).toEqual({ ungated_fix: 'false' });
    expect(lock).toBe(LOCK);
  });

  it('does not retry when the audit could not produce a report', () => {
    const { run } = fixAudit({ FAKE_NODE_STATUS: '2' });

    expect(run.status).toBe(0);
    expect(callsLogged('npm')).toEqual([gatedFix]);
    expect(run.outputs).toEqual({ ungated_fix: 'false' });
  });

  it('discards a gated fix that wanted to edit package.json and keeps the updated lockfile', () => {
    const { run, lock, audited } = fixAudit({ FAKE_NPM_GATED_LOCK: FIXED, FAKE_NPM_GATED_EDITS: 'package.json' });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual({ ungated_fix: 'false' });
    expect(lock).toBe(LOCK);
    expect(audited).toBe(LOCK);
    expect(run.gitCalls.filter((call) => call === 'checkout -- package.json')).toHaveLength(1);
  });

  it('discards a retry that wanted to edit package.json and keeps the gated lockfile', () => {
    const { run, lock } = fixAudit({
      FAKE_NPM_GATED_LOCK: FIXED,
      FAKE_NODE_STATUS: '1',
      FAKE_NPM_UNGATED_LOCK: YOUNGER,
      FAKE_NPM_UNGATED_EDITS: 'package.json',
    });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual({ ungated_fix: 'false' });
    expect(lock).toBe(FIXED);
    expect(run.gitCalls.filter((call) => call === 'checkout -- package.json')).toHaveLength(1);
  });

  it('discards a retry that moves a held pin back and keeps the gated lockfile', () => {
    const { run, lock } = fixAudit({
      FAKE_NPM_GATED_LOCK: FIXED,
      FAKE_NODE_STATUS: '1',
      FAKE_NPM_UNGATED_LOCK: YOUNGER,
      FAKE_NODE_LOWERED_LOCK: YOUNGER,
    });

    expect(run.status).toBe(0);
    expect(run.nodeCalls).toEqual([heldCheck(run), 'config/check-audit.mjs', heldCheck(run)]);
    expect(run.outputs).toEqual({ ungated_fix: 'false' });
    expect(lock).toBe(FIXED);
  });
});

describe('Dependabot cooldown', () => {
  it("holds npm version updates to the lockfile writers' release-age window and exemption", () => {
    const npm = dependabotUpdates().find((update) => update['package-ecosystem'] === 'npm');

    expect(npm?.cooldown).toEqual({ 'default-days': MIN_RELEASE_AGE_DAYS, exclude: [ALWAYS_AGE_EXEMPT] });
  });

  it('sets an integer default-days of at least 1 in every cooldown block', () => {
    // Dependabot's npm job read an exclude-only block as default-days 0, not the documented 3.
    const withoutWindow = dependabotUpdates().filter(({ cooldown }) => {
      const days = cooldown?.['default-days'];
      const hasWindow = typeof days === 'number' && Number.isInteger(days) && days >= 1;
      return cooldown !== undefined && !hasWindow;
    });

    expect(withoutWindow.map((update) => update['package-ecosystem'])).toEqual([]);
  });
});

describe.skipIf(!CAN_RUN)('lockfile refresh override floors', () => {
  const step = stepOf(REFRESH, 'refresh', 'floors');
  const floor = { package: 're2js', floor: '^2.8.7', kind: 'in-line', ghsas: ['GHSA-gg6h-894w-4m9c'] };

  beforeEach(() => {
    writeFileSync(join(work, 'package-lock.json'), '{"lockfileVersion":3}');
  });

  it.each([
    ['an in-line floor', { floors: [floor], rejections: [], requiresReview: false }, 'true', 'true', 'false'],
    ['a fresh floor', { floors: [{ ...floor, kind: 'fresh' }], rejections: [], requiresReview: true }, 'true', 'true', 'true'],
    ['only a rejection', { floors: [], rejections: [{ package: 'foo', reason: 'x', ghsas: ['G'] }], requiresReview: true }, 'false', 'false', 'true'],
    ['a clean tree', { floors: [], rejections: [], requiresReview: false }, 'true', 'false', 'false'],
  ])('publishes the verdict for %s', (_case, nodeOutput, complete, changed, review) => {
    const run = runStep(step, { env: {}, nodeOutput });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual({ planned: 'true', complete, overrides_changed: changed, requires_review: review, held_moved: 'false' });
    expect(run.nodeCalls).toEqual(['scripts/plan-override-floors.mjs --apply', heldCheck(run)]);
    expect(existsSync(join(run.temp, 'floors.json'))).toBe(true);
  });

  it('sends the floors to review, and tells the summary why, when raising them moved a held pin back', () => {
    const run = runStep(step, { env: { FAKE_NODE_CHECK_STATUS: '1' }, nodeOutput: { floors: [floor], rejections: [], requiresReview: false } });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual({ planned: 'true', complete: 'true', overrides_changed: 'true', requires_review: 'true', held_moved: 'true' });
  });

  it.each([
    ['the planner fails', { FAKE_NODE_STATUS: '1' }, { floors: [], rejections: [], requiresReview: false }],
    ['the plan lacks requiresReview', {}, { floors: [floor], rejections: [] }],
  ])('carries no floor and keeps no plan when %s', (_case, env, nodeOutput) => {
    const run = runStep(step, { env, nodeOutput });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual({ planned: 'false', complete: 'false', overrides_changed: 'false', requires_review: 'false', held_moved: 'false' });
    expect(existsSync(join(run.temp, 'floors.json'))).toBe(false);
  });

  it('closes stale refreshes on an unchanged tree only once the planner finished with no rejection', () => {
    const supersede = jobsOf(REFRESH).refresh?.steps.find((candidate) => candidate.name === 'Supersede stale refresh pull requests');

    expect(supersede?.if).toContain("(steps.diff.outputs.changed == 'false' && steps.floors.outputs.complete == 'true')");
  });

  it('lets a replacement supersede only once the planner finished, rejections or not', () => {
    const supersede = jobsOf(REFRESH).refresh?.steps.find((candidate) => candidate.name === 'Supersede stale refresh pull requests');

    expect(supersede?.if).toContain("(steps.pr.outputs.opened == 'true' && steps.floors.outputs.planned == 'true')");
    expect(supersede?.if).not.toMatch(/\|\|\s*steps\.pr\.outputs\.opened == 'true'\)/);
  });

  it('reports each floor in the step summary', () => {
    const run = runStep(step, { env: {}, nodeOutput: { floors: [floor], rejections: [], requiresReview: false } });

    expect(run.stepSummary).toContain('- re2js: ^2.8.7 (in-line) for GHSA-gg6h-894w-4m9c');
  });
});

describe.skipIf(!CAN_RUN)('lockfile refresh prune', () => {
  const step = stepOf(REFRESH, 'refresh', 'prune');

  it('keeps the prune result and reports each dropped override', () => {
    const run = runStep(step, { env: {}, nodeOutput: { pruned: ['uuid'], kept: [] } });

    expect(run.status).toBe(0);
    expect(run.nodeCalls).toEqual(['scripts/plan-override-floors.mjs --prune']);
    expect(existsSync(join(run.temp, 'prune.json'))).toBe(true);
    expect(run.stepSummary).toContain('- uuid: dropped');
  });

  it.each([
    ['pruning fails', { FAKE_NODE_STATUS: '1' }, { pruned: [] }],
    ['the result lacks its list', {}, { kept: [] }],
  ])('keeps every override when %s', (_case, env, nodeOutput) => {
    const run = runStep(step, { env, nodeOutput });

    expect(run.status).toBe(0);
    expect(existsSync(join(run.temp, 'prune.json'))).toBe(false);
  });
});

describe.skipIf(!CAN_RUN)('lockfile refresh orphan pins', () => {
  const step = stepOf(REFRESH, 'refresh', 'orphans');
  const manifest = '{"allowScripts":{"unrs-resolver@1.12.2":true}}';
  const dropped = 'orphan pin: unrs-resolver@1.12.2 no longer needs an install script\n';

  /**
   * Runs the step against a package.json holding the committed pins.
   * @param env - Step environment.
   * @param nodeText - What the fake `node` prints.
   * @returns The run, and the package.json the step left behind.
   */
  function runOrphans(env: Readonly<Record<string, string>>, nodeText: string): { run: IStepRun; left: string } {
    writeFileSync(join(work, 'package.json'), manifest);
    const run = runStep(step, { env, nodeText });
    return { run, left: readFileSync(join(work, 'package.json'), 'utf8') };
  }

  it('runs on every trigger, after the floors and before change detection, and never fails the job', () => {
    const ids = (jobsOf(REFRESH).refresh?.steps ?? []).map((candidate) => candidate.id);

    expect(step.if).toBeUndefined();
    expect(step['continue-on-error']).toBeUndefined();
    expect(ids.indexOf('orphans')).toBeGreaterThan(ids.indexOf('floors'));
    expect(ids.indexOf('orphans')).toBeLessThan(ids.indexOf('diff'));
  });

  it('drops only orphans through the checker and reports each in the step summary', () => {
    const { run } = runOrphans({}, dropped);

    expect(run.status).toBe(0);
    expect(run.nodeCalls).toEqual(['scripts/check-allow-scripts.mjs --drop-orphans']);
    expect(run.stepSummary).toContain('- unrs-resolver@1.12.2: dropped, it no longer needs an install script');
  });

  it('reports nothing when no pin is orphaned', () => {
    const { run } = runOrphans({}, 'No orphan allowScripts pins to drop.\n');

    expect(run.status).toBe(0);
    expect(run.stepSummary).toBe('');
    expect(existsSync(join(run.temp, 'orphans.json'))).toBe(false);
  });

  it('hands every withdrawn pin to the summary, scoped names included', () => {
    const lines = `${dropped}orphan pin: @scope/pkg@2.0.0 no longer needs an install script\n`;
    const { run } = runOrphans({}, lines);

    expect(run.status).toBe(0);
    expect(JSON.parse(readFileSync(join(run.temp, 'orphans.json'), 'utf8'))).toEqual({
      dropped: ['unrs-resolver@1.12.2', '@scope/pkg@2.0.0'],
    });
    expect(run.stepSummary).toContain('- unrs-resolver@1.12.2: dropped, it no longer needs an install script');
    expect(run.stepSummary).toContain('- @scope/pkg@2.0.0: dropped, it no longer needs an install script');
  });

  it('records only lines in the gate wording, so stray output never becomes a pin', () => {
    const { run } = runOrphans({}, `Checking pins...\n${dropped}orphan pin: broken line\nstale pin: a@1.0.0 -> a@2.0.0\n`);

    expect(JSON.parse(readFileSync(join(run.temp, 'orphans.json'), 'utf8'))).toEqual({ dropped: ['unrs-resolver@1.12.2'] });
  });

  it('discards a result an earlier run left behind', () => {
    writeFileSync(join(work, 'package.json'), manifest);
    const run = runStep(step, {
      env: {},
      nodeText: 'No orphan allowScripts pins to drop.\n',
      tempFiles: { 'orphans.json': { dropped: ['stale@1.0.0'] } },
    });

    expect(run.status).toBe(0);
    expect(existsSync(join(run.temp, 'orphans.json'))).toBe(false);
  });

  it('restores package.json, warns and carries on when the checker fails', () => {
    const { run, left } = runOrphans({ FAKE_NODE_STATUS: '1', FAKE_NODE_MANIFEST: '{"half":' }, dropped);

    expect(run.status).toBe(0);
    expect(left).toBe(manifest);
    expect(run.stepSummary).toBe('');
    expect(existsSync(join(run.temp, 'orphans.json'))).toBe(false);
  });
});

describe.skipIf(!CAN_RUN)('lockfile refresh change detection', () => {
  const step = stepOf(REFRESH, 'refresh', 'diff');

  it.each([
    ['nothing', '', 'false'],
    ['the lockfile', 'package-lock.json', 'true'],
    ['only package.json, as a prune does', 'package.json', 'true'],
  ])('reports a change when %s moved', (_case, modified, changed) => {
    const run = runStep(step, { env: { FAKE_GIT_DIFF: modified } });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual({ changed });
  });
});

describe.skipIf(!CAN_RUN)('lockfile refresh manifest guard', () => {
  const step = stepOf(REFRESH, 'refresh', 'verify');

  it('accepts a lockfile-only change without consulting the planner', () => {
    const run = runStep(step, { env: { FAKE_GIT_DIFF: 'package-lock.json' } });

    expect(run.status).toBe(0);
    expect(run.nodeCalls).toEqual([]);
  });

  it('vets a package.json change against the plan and prune result it was given', () => {
    const run = runStep(step, {
      env: { FAKE_GIT_DIFF: 'package-lock.json package.json' },
      tempFiles: { 'floors.json': {}, 'prune.json': {} },
    });

    expect(run.status).toBe(0);
    expect(run.nodeCalls).toEqual([
      `scripts/plan-override-floors.mjs --verify-manifest ${run.temp}/package.before.json --plan ${run.temp}/floors.json --prune-result ${run.temp}/prune.json`,
    ]);
  });

  it('allows no override key at all when neither step left a result', () => {
    const run = runStep(step, { env: { FAKE_GIT_DIFF: 'package.json' } });

    expect(run.nodeCalls).toEqual([`scripts/plan-override-floors.mjs --verify-manifest ${run.temp}/package.before.json`]);
  });

  it('fails when the planner rejects the package.json change', () => {
    const run = runStep(step, { env: { FAKE_GIT_DIFF: 'package.json', FAKE_NODE_STATUS: '1' } });

    expect(run.status).toBe(1);
  });

  it('fails on any other modified file before vetting the manifest', () => {
    const run = runStep(step, { env: { FAKE_GIT_DIFF: 'package.json .npmrc' } });

    expect(run.status).toBe(1);
    expect(run.nodeCalls).toEqual([]);
  });
});

describe.skipIf(!CAN_RUN)('lockfile refresh summary inputs and commit', () => {
  const summary = stepOf(REFRESH, 'refresh', 'summary');
  const nodeOutput = { title: TITLE, body: BODY, majorBumps: [] };

  it('summarises the lockfiles alone when neither override step left a result', () => {
    const run = runStep(summary, { env: {}, nodeOutput });

    expect(run.nodeCalls).toEqual([`scripts/summarize-refresh.mjs ${run.temp}/before.json package-lock.json`]);
  });

  it('hands the summary the plan and prune result when both exist', () => {
    const run = runStep(summary, { env: {}, nodeOutput, tempFiles: { 'floors.json': {}, 'prune.json': {} } });

    expect(run.nodeCalls).toEqual([
      `scripts/summarize-refresh.mjs ${run.temp}/before.json package-lock.json --floors ${run.temp}/floors.json --prune ${run.temp}/prune.json`,
    ]);
  });

  it('hands the summary the withdrawn pins when the orphans step recorded any', () => {
    const run = runStep(summary, { env: {}, nodeOutput, tempFiles: { 'orphans.json': { dropped: ['a@1.0.0'] } } });

    expect(run.nodeCalls).toEqual([
      `scripts/summarize-refresh.mjs ${run.temp}/before.json package-lock.json --orphans ${run.temp}/orphans.json`,
    ]);
  });

  it('passes all three results in a fixed order when every step left one', () => {
    const run = runStep(summary, {
      env: {},
      nodeOutput,
      tempFiles: { 'floors.json': {}, 'prune.json': {}, 'orphans.json': { dropped: ['a@1.0.0'] } },
    });

    expect(run.nodeCalls).toEqual([
      `scripts/summarize-refresh.mjs ${run.temp}/before.json package-lock.json --floors ${run.temp}/floors.json --prune ${run.temp}/prune.json --orphans ${run.temp}/orphans.json`,
    ]);
  });

  it('tells the summary when the audit fix took a release younger than the window', () => {
    const run = runStep(summary, { env: { UNGATED_FIX: 'true' }, nodeOutput });

    expect(run.nodeCalls).toEqual([`scripts/summarize-refresh.mjs ${run.temp}/before.json package-lock.json --ungated-fix`]);
  });

  it('tells the summary when raising a floor moved a held pin back', () => {
    const run = runStep(summary, { env: { HELD_MOVED: 'true' }, nodeOutput });

    expect(run.nodeCalls).toEqual([`scripts/summarize-refresh.mjs ${run.temp}/before.json package-lock.json --held-moved`]);
  });

  it('stages package.json alongside the lockfile', () => {
    const commit = jobsOf(REFRESH).refresh?.steps.find((step) => step.name === 'Commit the refresh');
    if (commit === undefined) throw new Error('no commit step');

    const run = runStep(commit, { env: { TITLE, BRANCH } });

    expect(run.status).toBe(0);
    expect(run.gitCalls).toContain('add package-lock.json package.json');
  });
});

describe.skipIf(!CAN_RUN)('lockfile refresh idempotency', () => {
  const step = stepOf(REFRESH, 'refresh', 'same');
  const sha = 'e'.repeat(40);
  const blobs = { FAKE_MANIFEST_BLOB: 'm'.repeat(40), FAKE_LOCK_BLOB: 'l'.repeat(40) };
  const env = { GH_TOKEN: 'token', MAJORS: '0', REQUIRES_REVIEW: 'false', UNGATED_FIX: 'false', ...blobs };
  const tree = (manifest: string, lock: string): Record<string, unknown> => ({
    [`repos/${REPO}/git/trees/${sha}`]: {
      tree: [
        { path: 'README.md', sha: 'r'.repeat(40) },
        { path: 'package.json', sha: manifest },
        { path: 'package-lock.json', sha: lock },
      ],
    },
  });
  const identical = tree(blobs.FAKE_MANIFEST_BLOB, blobs.FAKE_LOCK_BLOB);
  const upToDate = { [`repos/${REPO}/compare/main...${sha}`]: { behind_by: 0 } };

  /**
   * Builds an open refresh pull request as `gh pr list --json` returns it.
   * @param overrides - Fields to replace.
   * @returns The listed pull request.
   */
  function open(overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
    const base = { number: 7, headRefName: 'chore/lockfile-refresh-7', headRefOid: sha, isCrossRepository: false };
    return { ...base, labels: [], autoMergeRequest: { mergeMethod: 'SQUASH' }, ...overrides };
  }

  it('opens nothing when an up-to-date refresh carries the same files and review state', () => {
    const run = runStep(step, { env, gh: { ...identical, ...upToDate }, prList: [open()] });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual({ skip: 'true' });
  });

  it('matches a labelled refresh when this run also needs review', () => {
    const labels = [{ name: 'needs-manual-review' }];
    const run = runStep(step, {
      env: { ...env, REQUIRES_REVIEW: 'true' },
      gh: { ...identical, ...upToDate },
      prList: [open({ labels, autoMergeRequest: null })],
    });

    expect(run.outputs).toEqual({ skip: 'true' });
  });

  it.each([
    ['its lockfile differs', { prList: [open()], gh: { ...tree(blobs.FAKE_MANIFEST_BLOB, 'x'.repeat(40)), ...upToDate } }],
    ['its manifest differs', { prList: [open()], gh: { ...tree('x'.repeat(40), blobs.FAKE_LOCK_BLOB), ...upToDate } }],
    ['main moved past it', { prList: [open()], gh: { ...identical, [`repos/${REPO}/compare/main...${sha}`]: { behind_by: 1 } } }],
    ['it is labelled but this run would arm', { prList: [open({ labels: [{ name: 'needs-manual-review' }] })], gh: { ...identical, ...upToDate } }],
    ['this run would arm but its arming failed', { prList: [open({ autoMergeRequest: null })], gh: { ...identical, ...upToDate } }],
    ['its tree cannot be read', { prList: [open()], gh: upToDate }],
    ['its comparison cannot be read', { prList: [open()], gh: identical }],
    ['it comes from a fork', { prList: [open({ isCrossRepository: true })], gh: { ...identical, ...upToDate } }],
    ['it is not a refresh branch', { prList: [open({ headRefName: 'feature' })], gh: { ...identical, ...upToDate } }],
    ['none is open', { prList: [], gh: {} }],
  ])('opens a new refresh when %s', (_case, fixtures) => {
    const run = runStep(step, { env, ...fixtures });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual({ skip: 'false' });
  });

  it('treats a run that crossed a major as needing review', () => {
    const run = runStep(step, { env: { ...env, MAJORS: '1' }, gh: { ...identical, ...upToDate }, prList: [open()] });

    expect(run.outputs).toEqual({ skip: 'false' });
  });

  it.each([
    ['a labelled refresh', [open({ labels: [{ name: 'needs-manual-review' }], autoMergeRequest: null })], 'true'],
    ['an armed refresh', [open()], 'false'],
  ])('treats a run whose audit fix took a younger release as needing review, matching %s', (_case, prList, skip) => {
    const run = runStep(step, { env: { ...env, UNGATED_FIX: 'true' }, gh: { ...identical, ...upToDate }, prList });

    expect(run.outputs).toEqual({ skip });
  });
});

describe.skipIf(!CAN_RUN)('Dependabot auto-merge pull-request lookup', () => {
  const step = stepOf(AUTOMERGE, 'pr', 'find');
  const pullsPath = `repos/${REPO}/commits/${HEAD_SHA}/pulls`;

  it.each([
    ['a dispatched number', { DISPATCH_PR: '17', RUN_HEAD_SHA: '' }, {}, '17'],
    [
      'the open pull request of the tested head',
      { DISPATCH_PR: '', RUN_HEAD_SHA: HEAD_SHA },
      {
        [pullsPath]: [
          { state: 'closed', number: 3 },
          { state: 'open', number: 9 },
        ],
      },
      '9',
    ],
  ])('publishes %s', (_case, env, gh, number) => {
    const run = runStep(step, { env: { ...env, GH_TOKEN: 'token' }, gh });

    expect(run.status).toBe(0);
    expect(run.outputs.number).toBe(number);
  });

  it.each([
    ['the dispatch input is not a number', { DISPATCH_PR: '17/../x', RUN_HEAD_SHA: '' }, {}],
    ['the dispatch input has a leading zero', { DISPATCH_PR: '0786', RUN_HEAD_SHA: '' }, {}],
    ['the dispatch input is zero', { DISPATCH_PR: '0', RUN_HEAD_SHA: '' }, {}],
    ['the tested head has no open pull request', { DISPATCH_PR: '', RUN_HEAD_SHA: HEAD_SHA }, { [pullsPath]: [] }],
  ])('publishes nothing when %s', (_case, env, gh) => {
    const run = runStep(step, { env: { ...env, GH_TOKEN: 'token' }, gh });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual({});
  });

  it('fails without publishing when the lookup errors', () => {
    const run = runStep(step, { env: { DISPATCH_PR: '', RUN_HEAD_SHA: HEAD_SHA, GH_TOKEN: 'token' } });

    expect(run.status).not.toBe(0);
    expect(run.outputs).toEqual({});
  });

  it('keys the decision lock on the pull request the decision reads', () => {
    const automerge = jobsOf(AUTOMERGE).automerge;
    const resolve = stepOf(AUTOMERGE, 'automerge', 'resolve');

    expect(automerge?.needs).toBe('pr');
    expect(automerge?.concurrency?.group).toBe('dependabot-auto-merge-${{ needs.pr.outputs.number }}');
    expect(resolve.env?.CANDIDATE_PR).toBe('${{ needs.pr.outputs.number }}');
  });

  it('keeps every waiting run in a lock whose runs leave a moved head to a later run', () => {
    const locks = headDroppingLocks(join(ROOT, '.github/workflows'));
    const dropping = locks.filter(({ concurrency }) => {
      const lock = typeof concurrency === 'object' && concurrency !== null ? (concurrency as IConcurrency) : {};
      return lock.queue !== 'max' || lock['cancel-in-progress'] !== false;
    });

    expect(locks.map(({ job }) => job)).toContain('dependabot-auto-merge.yml:automerge');
    expect(dropping.map(({ job }) => job)).toEqual([]);
  });
});

describe.skipIf(!CAN_RUN)('Dependabot auto-merge resolve', () => {
  const step = stepOf(AUTOMERGE, 'automerge', 'resolve');
  const message = 'Bump katex from 0.18.9 to 0.18.10\n\n---\nupdated-dependencies:\n- dependency-name: katex\n';
  const ciWorkflow = step.env?.CI_WORKFLOW ?? '';
  const env = { CANDIDATE_PR: '5', RUN_HEAD_SHA: HEAD_SHA, GH_TOKEN: 'token', READ_TOKEN: 'read', CI_WORKFLOW: ciWorkflow };
  const runsPath = `repos/${REPO}/actions/workflows/${ciWorkflow}/runs?head_sha=${HEAD_SHA}&event=pull_request&per_page=100`;
  const passed = ciRun(300, '2026-05-04T08:15:00Z', 'success');

  /**
   * Builds a PR Pipeline run as the workflow-runs API lists it.
   * @param id - Run id.
   * @param started - Start of the run's latest attempt.
   * @param conclusion - Conclusion, or `null` while the run is in progress.
   * @returns The run.
   */
  function ciRun(id: number, started: string, conclusion: string | null): Record<string, unknown> {
    return { id, run_started_at: started, status: conclusion === null ? 'in_progress' : 'completed', conclusion };
  }

  /**
   * Builds the run list as the API pages it, each page carrying the total
   * GitHub reports; the fake gh serves the pages as `--paginate` asks.
   * @param pages - The runs on each page.
   * @param total - The total count GitHub reports; defaults to every run.
   * @returns The paged fixture.
   */
  function listing(pages: readonly (readonly Record<string, unknown>[])[], total = pages.flat().length): IPaged {
    return { fakePages: pages.map((runs) => ({ total_count: total, workflow_runs: runs })) };
  }

  /**
   * Fixtures for an open Dependabot pull request.
   * @param commits - The pull request's commits, oldest first.
   * @param runs - PR Pipeline run pages for its head, or `null` for an API error.
   * @returns The `gh api` fixtures.
   */
  function pullRequest(
    commits: readonly Record<string, unknown>[],
    runs: IPaged | null = listing([[passed]]),
  ): Record<string, unknown> {
    return {
      [`repos/${REPO}/pulls/5`]: {
        state: 'open',
        user: { login: 'dependabot[bot]' },
        head: { repo: { full_name: REPO }, sha: HEAD_SHA, ref: 'dependabot/npm_and_yarn/katex-0.18.10' },
      },
      [`repos/${REPO}/pulls/5/commits?per_page=100`]: commits,
      user: { login: 'owner' },
      [`repos/${REPO}/issues/5/comments`]: [],
      ...(runs === null ? {} : { [runsPath]: runs }),
    };
  }

  it('reads the metadata of a single Dependabot commit', () => {
    const run = runStep(step, { env, gh: pullRequest([dependabotCommit(HEAD_SHA, message)]) });

    expect(run.status).toBe(0);
    expect(run.outputs).toMatchObject({ number: '5', skip: 'false', disarm: 'false', ecosystem: 'npm_and_yarn' });
    expect(readFileSync(join(run.temp, 'message.txt'), 'utf8').trimEnd()).toBe(message.trimEnd());
  });

  it('distrusts a pull request with a second Dependabot commit', () => {
    const second = dependabotCommit(HEAD_SHA, 'Bump typescript from 6.0.3 to 7.0.0\n\n---\nupdated-dependencies:\n- dependency-name: typescript\n');
    const commits = [dependabotCommit('c'.repeat(40), message), second];

    const run = runStep(step, { env, gh: pullRequest(commits) });

    expect(run.status).toBe(0);
    expect(run.outputs).toMatchObject({ number: '5', skip: 'true', disarm: 'true' });
  });

  it.each([
    [
      'the newest run passed',
      [ciRun(299, '2026-05-04T08:01:00Z', 'failure'), passed],
      'success',
      '300',
    ],
    [
      'the newest run failed after a pass',
      [ciRun(299, '2026-05-04T08:01:00Z', 'success'), ciRun(300, '2026-05-04T08:15:00Z', 'failure')],
      'failure',
      '300',
    ],
    [
      'an older run was re-run last',
      [ciRun(299, '2026-05-04T08:40:00Z', 'success'), ciRun(300, '2026-05-04T08:15:00Z', 'failure')],
      'success',
      '299',
    ],
    [
      'two runs started the same second',
      [ciRun(301, '2026-05-04T08:15:00Z', 'failure'), ciRun(300, '2026-05-04T08:15:00Z', 'success')],
      'failure',
      '301',
    ],
    ['the newest run is in progress', [passed, ciRun(301, '2026-05-04T08:30:00Z', null)], 'pending', '301'],
    ['no run exists yet', [], 'pending', ''],
  ])('publishes the CI verdict and the run it came from when %s', (_case, runs, verdict, runId) => {
    const run = runStep(step, { env, gh: pullRequest([dependabotCommit(HEAD_SHA, message)], listing([runs])) });

    expect(run.status).toBe(0);
    expect(run.outputs).toMatchObject({ number: '5', skip: 'false', disarm: 'false', ci: verdict, ci_run_id: runId });
  });

  it('finds a re-run listed on a later page', () => {
    const pages = listing([[ciRun(300, '2026-05-04T08:15:00Z', 'failure')], [ciRun(299, '2026-05-04T08:40:00Z', 'success')]]);

    const run = runStep(step, { env, gh: pullRequest([dependabotCommit(HEAD_SHA, message)], pages) });

    expect(run.status).toBe(0);
    expect(run.outputs).toMatchObject({ number: '5', ci: 'success' });
  });

  it('fails after publishing the number when GitHub lists fewer runs than it counts', () => {
    const run = runStep(step, { env, gh: pullRequest([dependabotCommit(HEAD_SHA, message)], listing([[passed]], 1001)) });

    expect(run.status).not.toBe(0);
    expect(run.outputs).toEqual({ number: '5' });
  });

  it('fails after publishing the number when the CI runs cannot be listed', () => {
    const run = runStep(step, { env, gh: pullRequest([dependabotCommit(HEAD_SHA, message)], null) });

    expect(run.status).not.toBe(0);
    expect(run.outputs).toEqual({ number: '5' });
  });

  it('reads the verdict of the workflow that triggers it', () => {
    const triggers = parse(readFileSync(join(ROOT, AUTOMERGE), 'utf8')) as { on: { workflow_run: { workflows: string[] } } };
    const ci = parse(readFileSync(join(ROOT, '.github/workflows', ciWorkflow), 'utf8')) as { name: string };

    expect(triggers.on.workflow_run.workflows).toEqual([ci.name]);
  });

  it('decides on the verdict it read, never on the one its trigger carried', () => {
    const automerge = JSON.stringify(jobsOf(AUTOMERGE).automerge);
    const decide = stepOf(AUTOMERGE, 'automerge', 'decide');

    expect(automerge).not.toContain('workflow_run.conclusion');
    expect(decide.if).toContain("steps.resolve.outputs.ci == 'success'");
  });
});

describe.skipIf(!CAN_RUN)('Dependabot auto-merge advisory label reconcile', () => {
  const step = stepOf(AUTOMERGE, 'automerge', 'reconcile');
  const env = { PR_NUMBER: '5', GH_TOKEN: 'write', READ_TOKEN: 'read' };
  const pull = `repos/${REPO}/pulls/5`;
  const removal = `api -X DELETE repos/${REPO}/issues/5/labels/blocked-by-advisory`;

  it('runs on every verdict for a head the run owns', () => {
    expect(step.if).toBe("steps.resolve.outputs.skip == 'false'");
  });

  it('removes the label a verdict on an earlier head left', () => {
    const labels = [{ name: 'dependencies' }, { name: 'blocked-by-advisory' }];

    const run = runStep(step, { env, gh: { [pull]: { labels } } });

    expect(run.status).toBe(0);
    expect(run.ghCalls).toContain(removal);
    expect(run.stepSummary).toBe('- #5: blocked-by-advisory label removed\n');
  });

  it.each([
    ['carries no such label', { [pull]: { labels: [{ name: 'dependencies' }] } }],
    ['cannot have its labels read', {}],
  ])('removes nothing from a pull request that %s', (_case, gh) => {
    const run = runStep(step, { env, gh });

    expect(run.status).toBe(0);
    expect(run.ghCalls).not.toContain(removal);
  });
});

describe.skipIf(!CAN_RUN)('Dependabot auto-merge advisory triage', () => {
  const find = stepOf(AUTOMERGE, 'automerge', 'auditfail');
  const fetch = stepOf(AUTOMERGE, 'automerge', 'base');
  const audit = stepOf(AUTOMERGE, 'automerge', 'baseaudit');
  const label = stepOf(AUTOMERGE, 'automerge', 'block');
  const baseSha = 'd'.repeat(40);
  const jobsPath = `repos/${REPO}/actions/runs/300/jobs?per_page=100`;
  const comparePath = `repos/${REPO}/compare/main...${HEAD_SHA}`;
  const manifestPath = `repos/${REPO}/contents/package.json?ref=${baseSha}`;
  const lockPath = `repos/${REPO}/contents/package-lock.json?ref=${baseSha}`;

  /**
   * Builds the jobs of a PR Pipeline run whose audit step concluded as
   * given, beside another job whose step of the same name failed.
   * @param conclusion - Conclusion of the Build & Audit job's audit step.
   * @returns The jobs as the run-jobs API lists them.
   */
  function ciJobs(conclusion: string): Record<string, unknown> {
    return {
      jobs: [
        {
          name: 'Build & Audit',
          steps: [
            { name: 'Release signal guard', conclusion: 'success' },
            { name: 'Audit dependencies', conclusion },
          ],
        },
        { name: 'Unit Tests', steps: [{ name: 'Audit dependencies', conclusion: 'failure' }] },
      ],
    };
  }

  it('triages only a failed verdict on a head it vetted', () => {
    expect(find.if).toContain("steps.resolve.outputs.skip == 'false'");
    expect(find.if).toContain("steps.resolve.outputs.disarm != 'true'");
    expect(find.if).toContain("steps.resolve.outputs.ci == 'failure'");
  });

  it('looks for the job and step PR Pipeline names', () => {
    const pipeline = jobsOf('.github/workflows/pr.yml');
    const build = Object.values(pipeline).find((job) => (job as { name?: string }).name === 'Build & Audit');
    const step = build?.steps.find((candidate) => candidate.name === 'Audit dependencies');

    expect(step?.run).toBe('npm run audit -- --base "$RUNNER_TEMP/audit-base"');
    expect(find.run).toContain('select(.name == "Build & Audit")');
    expect(find.run).toContain('select(.name == "Audit dependencies")');
  });

  it.each([
    ['failure', { failed: 'true' }],
    ['success', {}],
    ['skipped', {}],
  ])('flags the run only when its own audit step concluded failure (%s)', (conclusion, outputs) => {
    const run = runStep(find, { env: { PR_NUMBER: '5', CI_RUN_ID: '300' }, gh: { [jobsPath]: ciJobs(conclusion) } });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual(outputs);
  });

  it.each([
    ['its jobs cannot be read', '300'],
    ['no run produced the verdict', ''],
  ])('flags nothing when %s', (_case, runId) => {
    const run = runStep(find, { env: { PR_NUMBER: '5', CI_RUN_ID: runId }, gh: {} });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual({});
  });

  const fetchEnv = { PR_NUMBER: '5', HEAD_SHA, BASE_BRANCH: 'main', GH_TOKEN: 'read' };
  const baseFiles = {
    [comparePath]: { merge_base_commit: { sha: baseSha } },
    [manifestPath]: { name: 'importer' },
    [lockPath]: { lockfileVersion: 3 },
  };

  it('fetches both manifests at the merge base', () => {
    const run = runStep(fetch, { env: fetchEnv, gh: baseFiles });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual({ ready: 'true', sha: baseSha });
    expect(JSON.parse(readFileSync(join(run.temp, 'base/package-lock.json'), 'utf8'))).toEqual({ lockfileVersion: 3 });
    expect(run.ghCalls.filter((call) => call.includes('/contents/'))).toEqual([
      `api -H Accept: application/vnd.github.raw+json ${manifestPath}`,
      `api -H Accept: application/vnd.github.raw+json ${lockPath}`,
    ]);
  });

  it.each([
    ['the comparison fails', comparePath, undefined],
    ['the merge base is missing', comparePath, { merge_base_commit: null }],
    ['the lockfile cannot be read', lockPath, undefined],
  ])('readies nothing when %s', (_case, path, answer) => {
    const gh: Record<string, unknown> = { ...baseFiles };
    if (answer === undefined) delete gh[path];
    else gh[path] = answer;

    const run = runStep(fetch, { env: fetchEnv, gh });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual({});
  });

  it('audits the merge base with no token in reach', () => {
    expect(Object.values(audit.env ?? {}).some((value) => SECRET_READ.test(value))).toBe(false);
  });

  it.each([
    ['0', {}],
    ['1', { blocked: 'true' }],
    ['2', {}],
  ])('blocks only when the merge-base audit exits 1 (exit %s)', (status, outputs) => {
    const run = runStep(audit, {
      env: { PR_NUMBER: '5', BASE_SHA: baseSha, GITHUB_WORKSPACE: '/workspace', FAKE_NODE_STATUS: status },
      tempFiles: { 'base/package-lock.json': {} },
    });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual(outputs);
    expect(run.nodeCalls).toEqual(['/workspace/config/check-audit.mjs']);
    expect(readFileSync(join(run.temp, '..', 'node-cwd.log'), 'utf8').trim()).toBe(join(run.temp, 'base'));
  });

  it('labels the pull request blocked by an advisory on its base', () => {
    const run = runStep(label, { env: { PR_NUMBER: '5', BASE_SHA: baseSha, GH_TOKEN: 'write' } });

    expect(run.status).toBe(0);
    expect(run.ghCalls).toContain(`api -X POST repos/${REPO}/issues/5/labels -f labels[]=blocked-by-advisory`);
    expect(run.stepSummary).toBe('- #5: labelled blocked-by-advisory\n');
  });

  it('labels only on a blocking audit, and a failed label write withdraws any arming', () => {
    const catchAll = jobsOf(AUTOMERGE).automerge?.steps.find((step) => step.name === 'Withdraw auto-merge when a write step failed');

    expect(label.if).toBe("steps.baseaudit.outputs.blocked == 'true'");
    expect(catchAll?.if).toContain("steps.block.outcome == 'failure'");
  });

  it('creates the label exactly as the lockfile refresh does', () => {
    const creation = (file: string): string[] =>
      [...readFileSync(join(ROOT, file), 'utf8').matchAll(/gh label create blocked-by-advisory[^']*'[^']*'/g)].map(([text]) =>
        text.replace(/\s*\\\s*/g, ' '),
      );

    expect(creation(AUTOMERGE)).toEqual(creation(REFRESH));
    expect(creation(AUTOMERGE)).toHaveLength(1);
  });
});

describe.skipIf(!CAN_RUN)('Dependabot rebase main audit', () => {
  const job = jobsOf(AUTOMERGE)['rebase-behind'];
  const step = stepOf(AUTOMERGE, 'rebase-behind', 'audit');

  it.each([
    ['0', 'true'],
    ['1', 'false'],
    ['2', 'false'],
  ])('reports main clean only when its audit exits 0 (exit %s)', (status, clean) => {
    const run = runStep(step, { env: { FAKE_NODE_STATUS: status } });

    expect(run.status).toBe(0);
    expect(run.outputs).toEqual({ clean });
    expect(run.nodeCalls).toEqual(['config/check-audit.mjs']);
  });

  it('holds RELEASE_TOKEN in the nudge step alone', () => {
    const holders = (job?.steps ?? []).filter((candidate) => SECRET_READ.test(JSON.stringify(candidate)));

    expect(SECRET_READ.test(JSON.stringify(job?.env ?? {}))).toBe(false);
    expect(holders.map((candidate) => candidate.id)).toEqual(['nudge']);
  });

  it('nudges armed pull requests even when the audit could not run', () => {
    expect(stepOf(AUTOMERGE, 'rebase-behind', 'nudge').if).toContain('!cancelled()');
  });
});

describe.skipIf(!CAN_RUN)('Dependabot rebase nudge', () => {
  const step = stepOf(AUTOMERGE, 'rebase-behind', 'nudge');
  const first = { number: 11, sha: 'b'.repeat(40) };
  const second = { number: 12, sha: 'c'.repeat(40) };
  const armed = { enabledAt: '2026-05-04T07:00:00Z' };
  const prList = [
    { number: first.number, headRefOid: first.sha, autoMergeRequest: armed },
    { number: second.number, headRefOid: second.sha, autoMergeRequest: armed },
  ];
  const env = { MAIN_CLEAN: 'false' };

  /**
   * Fixtures for an armed pull request three commits behind main, never
   * nudged since its head was committed.
   * @param pr - Its number and head commit.
   * @param pr.number - Pull request number.
   * @param pr.sha - Head commit.
   * @returns The `gh api` fixtures.
   */
  function behindMain(pr: { readonly number: number; readonly sha: string }): Record<string, unknown> {
    return {
      [`repos/${REPO}/compare/main...${pr.sha}`]: { behind_by: 3 },
      [`repos/${REPO}/commits/${pr.sha}`]: { commit: { committer: { date: '2026-05-04T08:00:00Z' } } },
      [`repos/${REPO}/issues/${pr.number}/comments`]: [],
    };
  }

  /**
   * Lists the pull requests a run asked Dependabot to rebase.
   * @param run - The step run.
   * @returns The nudged pull request numbers.
   */
  function nudged(run: IStepRun): string[] {
    return run.ghCalls.filter((call) => call.startsWith('pr comment ')).map((call) => call.split(' ')[2] ?? '');
  }

  it('nudges the oldest armed pull request behind main', () => {
    const gh = { user: { login: 'owner' }, ...behindMain(first), ...behindMain(second) };

    const run = runStep(step, { env, gh, prList });

    expect(run.status).toBe(0);
    expect(nudged(run)).toEqual(['11']);
  });

  /**
   * Formats a time the given number of hours ago as GitHub does.
   * @param hours - Hours before now.
   * @returns The ISO-8601 UTC timestamp, without milliseconds.
   */
  function hoursAgo(hours: number): string {
    return new Date(Date.now() - hours * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  }

  /**
   * Fixtures for both pull requests behind main, the first already nudged.
   * @param times - When each earlier nudge on the first was posted.
   * @returns The `gh api` fixtures.
   */
  function nudgedAt(times: readonly string[]): Record<string, unknown> {
    const comments = times.map((created_at) => ({ user: { login: 'owner' }, body: '@dependabot rebase', created_at }));
    return {
      user: { login: 'owner' },
      ...behindMain(first),
      ...behindMain(second),
      [`repos/${REPO}/issues/${first.number}/comments`]: comments,
    };
  }

  it.each([
    ['waits on a pull request nudged under two hours ago', [hoursAgo(1)], []],
    ['nudges a pull request once more after two hours', [hoursAgo(3)], ['11']],
    ['moves on after two unanswered nudges', [hoursAgo(5), hoursAgo(3)], ['12']],
    ['ignores nudges made before the head commit', ['2026-05-04T07:00:00Z', '2026-05-04T07:30:00Z'], ['11']],
  ])('%s', (_case, times, expected) => {
    const run = runStep(step, { env, gh: nudgedAt(times), prList });

    expect(run.status).toBe(0);
    expect(nudged(run)).toEqual(expected);
  });

  it('reads past a comment that has no body', () => {
    const gh = {
      user: { login: 'owner' },
      ...behindMain(first),
      ...behindMain(second),
      [`repos/${REPO}/issues/${first.number}/comments`]: [{ user: { login: 'owner' }, body: null, created_at: '2026-05-04T09:00:00Z' }],
    };

    const run = runStep(step, { env, gh, prList });

    expect(run.status).toBe(0);
    expect(nudged(run)).toEqual(['11']);
  });

  it.each([
    ['its comparison with main fails', `repos/${REPO}/compare/main...${first.sha}`, undefined],
    ['its head commit cannot be read', `repos/${REPO}/commits/${first.sha}`, undefined],
    ['its head commit carries no date', `repos/${REPO}/commits/${first.sha}`, { commit: { committer: {} } }],
    [
      'its head commit carries an impossible date',
      `repos/${REPO}/commits/${first.sha}`,
      { commit: { committer: { date: '2026-99-99T99:99:99Z' } } },
    ],
    ['its comments cannot be read', `repos/${REPO}/issues/${first.number}/comments`, undefined],
    ['its comments are not a list', `repos/${REPO}/issues/${first.number}/comments`, { message: 'Bad gateway' }],
    ['a page of its comments is not a list', `repos/${REPO}/issues/${first.number}/comments`, { fakePages: [[], null] }],
    [
      'an earlier rebase request carries no readable date',
      `repos/${REPO}/issues/${first.number}/comments`,
      [{ user: { login: 'owner' }, body: '@dependabot rebase', created_at: '9999' }],
    ],
    [
      'an earlier rebase request carries an impossible date',
      `repos/${REPO}/issues/${first.number}/comments`,
      [{ user: { login: 'owner' }, body: '@dependabot rebase', created_at: '2026-99-99T99:99:99Z' }],
    ],
  ])('skips a pull request when %s and nudges the next', (_case, path, answer) => {
    const gh: Record<string, unknown> = { user: { login: 'owner' }, ...behindMain(first), ...behindMain(second) };
    if (answer === undefined) delete gh[path];
    else gh[path] = answer;

    const run = runStep(step, { env, gh, prList });

    expect(run.status).toBe(0);
    expect(nudged(run)).toEqual(['12']);
  });

  const blocked = { number: 10, sha: 'd'.repeat(40) };

  /**
   * Lists an unarmed pull request ahead of the two armed ones.
   * @param labels - Labels on the unarmed pull request.
   * @returns The pull request list.
   */
  function withUnarmed(labels: readonly string[]): unknown[] {
    const unarmed = { number: blocked.number, headRefOid: blocked.sha, autoMergeRequest: null, labels: labels.map((name) => ({ name })) };
    return [unarmed, ...prList];
  }

  it('nudges a blocked pull request in number order once main audits clean, leaving its label on', () => {
    const gh = { user: { login: 'owner' }, ...behindMain(blocked), ...behindMain(first), ...behindMain(second) };

    const run = runStep(step, { env: { MAIN_CLEAN: 'true' }, gh, prList: withUnarmed(['blocked-by-advisory']) });

    expect(run.status).toBe(0);
    expect(nudged(run)).toEqual(['10']);
    expect(run.ghCalls.filter((call) => /-X (?:POST|DELETE)/.test(call))).toEqual([]);
    expect(run.stepSummary).toBe('- #10: asked Dependabot to rebase past the advisory main no longer carries\n');
  });

  it.each([
    ['a blocked pull request while main audits red', ['blocked-by-advisory'], 'false'],
    ['a blocked pull request while main went unaudited', ['blocked-by-advisory'], ''],
    ['an unlabelled unarmed pull request', ['dependencies'], 'true'],
  ])('leaves %s alone', (_case, labels, clean) => {
    const gh = { user: { login: 'owner' }, ...behindMain(blocked), ...behindMain(first), ...behindMain(second) };

    const run = runStep(step, { env: { MAIN_CLEAN: clean }, gh, prList: withUnarmed(labels) });

    expect(run.status).toBe(0);
    expect(nudged(run)).toEqual(['11']);
  });

  it('skips a blocked pull request that is not behind main and nudges the next', () => {
    const gh = {
      user: { login: 'owner' },
      ...behindMain(blocked),
      [`repos/${REPO}/compare/main...${blocked.sha}`]: { behind_by: 0 },
      ...behindMain(first),
      ...behindMain(second),
    };

    const run = runStep(step, { env: { MAIN_CLEAN: 'true' }, gh, prList: withUnarmed(['blocked-by-advisory']) });

    expect(run.status).toBe(0);
    expect(nudged(run)).toEqual(['11']);
  });
});

describe.skipIf(!CAN_RUN)('Dependabot auto-merge approval', () => {
  const step = stepOf(AUTOMERGE, 'automerge', 'arm');
  const reviews = `repos/${REPO}/pulls/42/reviews`;

  /**
   * Runs the arm step for pull request 42 at HEAD_SHA, with its reviews paged.
   * @param pages - The reviews on each page.
   * @returns The step run.
   */
  function arm(pages: readonly unknown[]): IStepRun {
    mkdirSync(join(work, 'runner-temp'), { recursive: true });
    writeFileSync(join(work, 'runner-temp', 'disarm.sh'), 'disarm() { :; }\n');
    const gh = {
      user: { login: 'owner' },
      [`repos/${REPO}/pulls/42`]: { head: { sha: HEAD_SHA } },
      [reviews]: { fakePages: pages },
    };
    const env = { PR_NUMBER: '42', HEAD_SHA, DECISION_REASON: 'patch', GITHUB_STEP_SUMMARY: join(work, 'summary') };
    return runStep(step, { env, gh });
  }

  /**
   * Counts the approvals a run posted.
   * @param run - The step run.
   * @returns How many approvals it posted.
   */
  function approvals(run: IStepRun): number {
    return run.ghCalls.filter((call) => call.startsWith(`api -X POST ${reviews}`)).length;
  }

  it.each([
    ['approves a head it has not approved', [[]], 1],
    [
      'finds its approval of the head on a later page',
      [[{ user: { login: 'other' } }], [{ user: { login: 'owner' }, state: 'APPROVED', commit_id: HEAD_SHA }]],
      0,
    ],
  ])('%s, then arms auto-merge', (_case, pages, posted) => {
    const run = arm(pages);

    expect(run.status).toBe(0);
    expect(approvals(run)).toBe(posted);
    expect(run.ghCalls.filter((call) => call.startsWith('pr merge 42 '))).toHaveLength(1);
  });

  it('stops before approving when a page of reviews is not a list', () => {
    const run = arm([[], null]);

    expect(run.status).not.toBe(0);
    expect(approvals(run)).toBe(0);
    expect(run.ghCalls.filter((call) => call.startsWith('pr merge '))).toEqual([]);
  });
});

describe.skipIf(!CAN_RUN)('npm pin for lockfile writers', () => {
  const action = parse(readFileSync(join(ROOT, PIN_NPM, 'action.yml'), 'utf8')) as { runs: { steps: IStep[] } };
  const step = action.runs.steps.find((candidate) => candidate.id === 'pin') ?? {};

  /**
   * Runs the pin step against a Dockerfile.
   * @param dockerfile - Dockerfile contents.
   * @param npmVersion - What `npm --version` reports; defaults to the installed version.
   * @returns The run and every npm call it made.
   */
  function pin(dockerfile: string, npmVersion = ''): { run: IStepRun; npmCalls: string[] } {
    writeFileSync(join(work, 'Dockerfile'), dockerfile);
    const run = runStep(step, { env: { FAKE_NPM_VERSION: npmVersion } });
    const log = join(work, 'npm-calls.log');
    return { run, npmCalls: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [] };
  }

  it('installs the exact npm the Dockerfile pins', () => {
    const { run, npmCalls } = pin('FROM node:26-slim\nARG NPM_VERSION=12.2.1\n');

    expect(run.status).toBe(0);
    expect(npmCalls).toEqual(['install -g npm@12.2.1 --ignore-scripts', '--version']);
  });

  it('pins the version the repository Dockerfile names', () => {
    const { run, npmCalls } = pin(readFileSync(join(ROOT, 'Dockerfile'), 'utf8'));

    expect(run.status).toBe(0);
    expect(npmCalls[0]).toMatch(/^install -g npm@\d+\.\d+\.\d+ --ignore-scripts$/);
  });

  it('fails when npm still reports another version after the install', () => {
    const { run } = pin('ARG NPM_VERSION=12.2.1\n', '11.21.1');

    expect(run.status).not.toBe(0);
  });

  it.each([
    ['names no npm version', 'FROM node:26-slim\n'],
    ['names a range', 'ARG NPM_VERSION=^12\n'],
    ['quotes the version', 'ARG NPM_VERSION="12.2.1"\n'],
    ['names two versions', 'ARG NPM_VERSION=12.2.1\nARG NPM_VERSION=12.3.0\n'],
  ])('installs nothing when the Dockerfile %s', (_case, dockerfile) => {
    const { run, npmCalls } = pin(dockerfile);

    expect(run.status).not.toBe(0);
    expect(npmCalls).toEqual([]);
  });

  it('lockfile-sync pins npm before its first npm command', () => {
    const steps = jobsOf(SYNC).sync?.steps ?? [];
    const pinAt = steps.findIndex(usesPinNpm);

    expect(pinAt).toBeGreaterThanOrEqual(0);
    expect(pinAt).toBeLessThan(steps.findIndex((s) => /^\s*npm\s/m.test(s.run ?? '')));
  });

  it('pins npm only in jobs that can read no secret', () => {
    const pinned = pinnedJobs(join(ROOT, '.github/workflows'));

    expect(pinned.map(({ job }) => job)).toContain('lockfile-sync.yml:sync');
    expect(pinned.filter(({ readsSecret }) => readsSecret)).toEqual([]);
  });

  it.each([
    ['a secret by property', 'a.yml', `./${PIN_NPM}`, { env: { T: '${{ secrets.TOKEN }}' } }],
    ['a secret by index', 'b.yaml', `./${PIN_NPM}/`, { env: { T: "${{ secrets['TOKEN'] }}" } }],
    ['a secret through a remote ref', 'c.yml', `${REPO}/${PIN_NPM}@main`, { env: { T: '${{ secrets.TOKEN }}' } }],
    ['the whole secrets context', 'd.yml', './.github/actions/ci/./pin-npm', { env: { T: '${{ toJSON(secrets) }}' } }],
    ['a secret in upper case', 'e.yml', './.github/actions/x/../ci/pin-npm', { env: { T: '${{ SECRETS.TOKEN }}' } }],
    ['the GitHub token', 'f.yml', `./${PIN_NPM}`, { env: { T: '${{ github.token }}' } }],
    ['the whole github context', 'g.yml', `./${PIN_NPM}`, { env: { T: '${{ toJSON(github) }}' } }],
    ['the GitHub token in a bare condition', 'h.yml', `./${PIN_NPM}`, { if: "github['token'] != ''" }],
  ])('notices a pinned job that reads %s', (_case, file, uses, read) => {
    const steps = [{ uses }, { run: 'echo', ...read }];
    writeFileSync(join(work, file), stringify({ on: 'push', jobs: { j: { 'runs-on': 'ubuntu-latest', steps } } }));

    expect(pinnedJobs(work)).toEqual([{ job: `${file}:j`, readsSecret: true }]);
  });

  it('runs the npm pin from no other action, which the job check cannot see into', () => {
    expect(actionFiles(ROOT)).toContain(`${PIN_NPM}/action.yml`);
    expect(nestedPins(ROOT)).toEqual([]);
  });

  it('notices an action outside .github that runs the npm pin', () => {
    spawnSync('git', ['init', '-q'], { cwd: work });
    mkdirSync(join(work, 'ci/wrapper'), { recursive: true });
    const wrapper = { runs: { using: 'composite', steps: [{ uses: `./${PIN_NPM}` }] } };
    writeFileSync(join(work, 'ci/wrapper/action.yaml'), stringify(wrapper));

    expect(nestedPins(work)).toEqual(['ci/wrapper/action.yaml']);
  });

  it('installs no package in the job that later holds RELEASE_TOKEN', () => {
    const steps = jobsOf(REFRESH).refresh?.steps ?? [];

    expect(JSON.stringify(steps)).toContain('secrets.RELEASE_TOKEN');
    expect(steps.filter(usesPinNpm)).toEqual([]);
    expect(steps.filter((s) => /\b(npm (install|i|ci|exec)|npx)\b/.test(s.run ?? ''))).toEqual([]);
  });

  it('refuses a branch-supplied .npmrc before it installs npm', () => {
    const steps = jobsOf(SYNC).sync?.steps ?? [];
    const refuseAt = steps.findIndex((s) => s.name === 'Refuse a branch-supplied npm config');

    expect(refuseAt).toBeGreaterThanOrEqual(0);
    expect(refuseAt).toBeLessThan(steps.findIndex(usesPinNpm));
  });
});

/** Settings that keep a scratch repository independent of the caller's git config. */
const SCRATCH_GIT = ['user.name=Fixture', 'user.email=fixture@example.test', 'commit.gpgSign=false', 'core.hooksPath=/dev/null'];

/**
 * Environment without the caller's git variables. git sets GIT_DIR while it
 * runs a hook, which would point a scratch command at this repository.
 * @returns The environment for a child process that runs git.
 */
function scratchGitEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
}

/**
 * Runs the real git in a scratch folder and fails the test on error.
 * @param cwd - Folder to run in.
 * @param args - git arguments.
 */
function git(cwd: string, ...args: string[]): void {
  const settings = SCRATCH_GIT.flatMap((setting) => ['-c', setting]);
  const run = spawnSync('git', [...settings, ...args], { cwd, env: scratchGitEnv(), encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
}

/**
 * Commits a manifest and a lockfile whose text names the commit.
 * @param repo - Scratch repository.
 * @param name - Commit message, and the first word of both files.
 */
function commitManifests(repo: string, name: string): void {
  writeFileSync(join(repo, 'package.json'), `${name} manifest\n`);
  writeFileSync(join(repo, 'package-lock.json'), `${name} lockfile\n`);
  git(repo, 'add', '--all');
  git(repo, 'commit', '--quiet', '-m', name);
}

/**
 * Clones a repository whose newest commit changes both manifests on top of
 * `main`, two commits deep, as actions/checkout does with `fetch-depth: 2`.
 * @param merged - Whether that commit merges a branch, as a pull request's
 *   merge commit does, rather than sitting on main itself, as a squash does.
 * @returns The clone's path.
 */
function shallowCloneOfChange(merged: boolean): string {
  const origin = join(work, 'origin');
  mkdirSync(origin);
  git(origin, 'init', '--quiet', '--initial-branch=main');
  commitManifests(origin, 'older');
  commitManifests(origin, 'main');
  if (merged) git(origin, 'checkout', '--quiet', '-b', 'change');
  commitManifests(origin, 'change');
  if (merged) {
    git(origin, 'checkout', '--quiet', 'main');
    git(origin, 'merge', '--quiet', '--no-ff', '-m', 'merge', 'change');
  }
  git(work, 'clone', '--quiet', '--depth=2', '--branch=main', pathToFileURL(origin).href, 'clone');
  return join(work, 'clone');
}

describe('PR Pipeline audit decoupling', () => {
  const pipeline = jobsOf(PR_PIPELINE);
  const build = pipeline.build;
  const distReady = "${{ !cancelled() && needs.build.outputs.dist_ready == 'true' }}";

  it('audits last, after dist is uploaded and marked ready', () => {
    const names = build.steps.map((step) => step.name ?? step.uses ?? step.run ?? '');
    const uploadAt = build.steps.findIndex((step) => step.uses?.startsWith('actions/upload-artifact@'));
    const markAt = build.steps.findIndex((step) => step.id === 'dist');

    expect(names.at(-1)).toBe('Audit dependencies');
    expect(uploadAt).toBeGreaterThanOrEqual(0);
    // A skipped or tolerated upload would still let the marker run, so the jobs
    // that download `dist` would start without it.
    expect(build.steps[uploadAt].if).toBeUndefined();
    expect(build.steps[uploadAt]['continue-on-error']).toBeUndefined();
    expect(markAt).toBe(uploadAt + 1);
    expect(build.steps[markAt].run).toBe('echo "ready=true" >> "$GITHUB_OUTPUT"');
    expect(build.steps[markAt].if).toBeUndefined();
    expect(build.outputs?.dist_ready).toBe('${{ steps.dist.outputs.ready }}');
  });

  it('audits against the base it extracted, from a checkout deep enough to hold it', () => {
    const checkout = build.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
    const extractAt = build.steps.findIndex((step) => step.id === 'base');

    expect(checkout?.with?.['fetch-depth']).toBe(2);
    expect(extractAt).toBe(build.steps.length - 2);
    // A tolerated extraction would leave the audit without a base to compare with.
    expect(build.steps[extractAt].if).toBeUndefined();
    expect(build.steps[extractAt]['continue-on-error']).toBeUndefined();
  });

  /**
   * Runs the extraction step in a repository, with the real git.
   * @param cwd - The repository the step runs in.
   * @returns The exit status, and the folder the step fills.
   */
  function extractBase(cwd: string): { status: number | null; folder: string } {
    const run = spawnSync('bash', ['-e', '-c', stepOf(PR_PIPELINE, 'build', 'base').run ?? 'exit 99'], {
      cwd,
      env: { ...scratchGitEnv(), RUNNER_TEMP: work },
    });
    return { status: run.status, folder: join(work, 'audit-base') };
  }

  it.skipIf(!CAN_RUN).each([
    ['a pull request merge commit', true],
    ['a squash commit pushed to main', false],
  ])('extracts the manifests %s builds on, not its own', (_case, merged) => {
    const { status, folder } = extractBase(shallowCloneOfChange(merged));

    expect(status).toBe(0);
    expect(readFileSync(join(folder, 'package.json'), 'utf8')).toBe('main manifest\n');
    expect(readFileSync(join(folder, 'package-lock.json'), 'utf8')).toBe('main lockfile\n');
  });

  it.skipIf(!CAN_RUN)('fails the build when the checkout does not hold the base commit', () => {
    git(work, 'init', '--quiet');
    commitManifests(work, 'change');

    expect(extractBase(work).status).toBe(128);
  });

  it('lets a failing audit fail the build job: no condition, no continue-on-error', () => {
    const audit = build.steps.at(-1);

    expect(audit?.run).toBe('npm run audit -- --base "$RUNNER_TEMP/audit-base"');
    expect(audit?.if).toBeUndefined();
    expect(audit?.['continue-on-error']).toBeUndefined();
    expect(build['continue-on-error']).toBeUndefined();
  });

  it.each(['validate', 'e2e'])('runs %s once dist is ready, even when the audit fails', (id) => {
    expect(pipeline[id].needs).toBe('build');
    expect(pipeline[id].if).toBe(distReady);
  });

  it('passes E2E its secrets only when the build passed and the tree has no open advisory', () => {
    const secrets = Object.entries(pipeline.e2e.secrets ?? {});
    const gated = (name: string): string =>
      `\${{ needs.build.result == 'success' && needs.build.outputs.audit_clean == 'true' && secrets.${name} || '' }}`;

    expect(build.steps.at(-1)?.id).toBe('audit');
    expect(build.outputs?.audit_clean).toBe('${{ steps.audit.outputs.audit_clean }}');
    expect(secrets.length).toBeGreaterThan(0);
    for (const [name, value] of secrets) {
      expect(value).toBe(gated(name));
    }
  });

  it('runs SonarCloud Analysis on a passing Test & Lint whatever the audit says', () => {
    expect(pipeline.sonar.needs).toBe('validate');
    expect(pipeline.sonar.if).toBe("${{ !cancelled() && needs.validate.result == 'success' }}");
  });

  it('feeds CI Pass the build result on every run', () => {
    expect(pipeline['ci-pass'].if).toBe('always()');
    expect(pipeline['ci-pass'].needs).toContain('build');
    expect(pipeline['ci-pass'].steps[0].env?.R_BUILD).toBe('${{ needs.build.result }}');
  });

  it.skipIf(!CAN_RUN)('turns CI Pass red when the build job fails, audit included', () => {
    const verdict = pipeline['ci-pass'].steps[0];
    const passing = {
      R_VALIDATE: 'success',
      R_DOCS: 'success',
      R_SECURITY: 'success',
      R_SEMGREP: 'success',
      R_TRIVY: 'success',
      R_LICENSES: 'success',
      R_SONAR: 'success',
      R_E2E: 'success',
    };

    expect(runStep(verdict, { env: { ...passing, R_BUILD: 'success' } }).status).toBe(0);
    expect(runStep(verdict, { env: { ...passing, R_BUILD: 'failure' } }).status).toBe(1);
  });
});

describe('job token write scopes', () => {
  const writes = { 'security-events': 'write' };
  const checkout = { uses: 'actions/checkout@v7' };
  const clean = { uses: 'actions/checkout@v7', with: { 'persist-credentials': false } };

  /**
   * Writes a workflow `w.yml` into the scratch repository.
   * @param workflow - Workflow fields beside `on`.
   */
  function writeWorkflow(workflow: Readonly<Record<string, unknown>>): void {
    mkdirSync(join(work, '.github/workflows'), { recursive: true });
    writeFileSync(join(work, '.github/workflows/w.yml'), stringify({ on: 'push', ...workflow }));
  }

  it('lets only the jobs that deploy, publish, upload SARIF or post write with the job token on main', () => {
    expect(writeScopes(ROOT)).toEqual({
      'docs.yml:deploy': ['id-token', 'pages'],
      'lockfile-refresh.yml:advisory': ['issues'],
      'pr-status-watch.yml:reflect': ['pull-requests'],
      'pr.yml:security': ['security-events'],
      'pr.yml:trivy': ['security-events'],
      'release.yml:build': ['packages'],
      'release.yml:publish': ['packages'],
      'stale.yml:stale': ['issues'],
    });
  });

  it('leaves the job token out of every checkout of a job that can write on main', () => {
    expect(persistedTokenJobs(ROOT)).toEqual([]);
  });

  it("reads a job's own permissions in place of its workflow's", () => {
    const jobs = { own: { permissions: { contents: 'read' } }, inherits: {} };
    writeWorkflow({ permissions: { contents: 'read', issues: 'write' }, jobs });

    expect(writeScopes(work)).toEqual({ 'w.yml:inherits': ['issues'] });
  });

  it.each([
    ['write-all', 'write-all', ['write-all']],
    ['read-all', 'read-all', undefined],
    ['an empty map', {}, undefined],
    ['no permissions at either level', undefined, ['repository default']],
  ])('reads %s as Actions grants it', (_case, permissions, expected) => {
    writeWorkflow({ jobs: { j: { permissions } } });

    expect(writeScopes(work)['w.yml:j']).toEqual(expected);
  });

  it('finds a job that can write and keeps the token on checkout, directly or through a local action', () => {
    const local = { uses: './.github/actions/co' };
    const fetching = { uses: 'actions/checkout@v7', with: { 'fetch-depth': 0 } };
    mkdirSync(join(work, '.github/actions/co'), { recursive: true });
    writeFileSync(join(work, '.github/actions/co/action.yml'), stringify({ runs: { using: 'composite', steps: [local, checkout] } }));
    writeWorkflow({
      jobs: {
        direct: { permissions: writes, steps: [fetching] },
        local: { permissions: writes, steps: [clean, local] },
        clean: { permissions: writes, steps: [clean] },
        reads: { permissions: { contents: 'read' }, steps: [checkout] },
      },
    });

    expect(persistedTokenJobs(work)).toEqual(['w.yml:direct', 'w.yml:local']);
  });

  it('finds a job that can write and calls a reusable workflow of another repository, whose checkouts no file here shows', () => {
    writeWorkflow({
      jobs: {
        remote: { permissions: writes, uses: 'octo/ci/.github/workflows/scan.yml@v1' },
        local: { permissions: writes, uses: './.github/workflows/scan.yml' },
        reads: { permissions: { contents: 'read' }, uses: 'octo/ci/.github/workflows/scan.yml@v1' },
      },
    });

    expect(persistedTokenJobs(work)).toEqual(['w.yml:remote']);
  });
});

describe('privileged jobs run no package code', () => {
  /** A composite action with these steps. */
  const composite = (...steps: readonly Readonly<Record<string, unknown>>[]): string =>
    stringify({ runs: { using: 'composite', steps } });

  const FIXTURES: Readonly<Record<string, string>> = {
    'scripts/ok.mjs': "// Once imported from 'yaml'.\nimport { readFileSync } from 'node:fs';\nimport './lib.mjs';\n",
    'scripts/lib.mjs': "import { join } from 'node:path';\nexport const helper = join;\n",
    'config/ok.mjs': "export * from '../scripts/lib.mjs';\nexport { readFileSync };\n",
    'scripts/pkg.mjs': "import { parse } from 'yaml';\n",
    'scripts/via.mjs': "import './pkg.mjs';\n",
    'scripts/computed.mjs': 'await import(process.argv[2]);\n',
    'config/required.mjs': "const pad = require('left-pad');\n",
    'scripts/hooks.mjs': "import { register } from 'node:module';\n",
    'scripts/up.mjs': "import '../../outside.mjs';\n",
    'scripts/climb.mjs': "import './%2e%2e/../../scripts/ok.mjs';\n",
    'scripts/nm.mjs': "import '../node_modules/ms/index.js';\n",
    'scripts/node.mjs': "import 'node:fs';\n",
    'scripts/node_modules/x/index.mjs': '',
    'node_modules/ms/index.js': '',
    'node_modules/x/action.yml': composite({ run: 'echo ok', shell: 'bash' }),
    'nested/scripts/ok.mjs': "import 'yaml';\n",
    'scripts/cjs.mjs': "import './helper.cjs';\n",
    'scripts/helper.cjs': "module.require('yaml');\n",
    'scripts/module-require.mjs': "module.require('yaml');\n",
    'scripts/element-require.mjs': "module['require']('yaml');\n",
    'scripts/builtin.mjs': "process.getBuiltinModule('module').createRequire(import.meta.url)('yaml');\n",
    'scripts/builtin-name.mjs': "const { getBuiltinModule } = process;\ngetBuiltinModule('node:module');\n",
    'scripts/paren-loader.mjs': "(process.getBuiltinModule)('module').createRequire(import.meta.url)('yaml');\n",
    'scripts/call-loader.mjs': "require.call(null, 'yaml');\n",
    'scripts/alias-loader.mjs': "const load = process.getBuiltinModule;\nload('module');\n",
    '.github/actions/wd/action.yml': composite({ run: 'node scripts/ok.mjs', shell: 'bash', 'working-directory': 'nested' }),
    'scripts/cycle-a.mjs': "import './cycle-b.mjs';\n",
    'scripts/cycle-b.mjs': "import './cycle-a.mjs';\n",
    'scripts/encoded.mjs': "import './%6eode_modules/ran/index.mjs';\n",
    'scripts/%6eode_modules/ran/index.mjs': "import 'node:fs';\n",
    'scripts/query.mjs': "import './node_modules/ran/index.mjs?/../../../ok.mjs';\n",
    'scripts/fragment.mjs': "import './node_modules/ran/index.mjs#/../../../ok.mjs';\n",
    'scripts/node_modules/ran/index.mjs': "process.stdout.write('package code ran');\n",
    'tests/x.mjs': '',
    '.github/actions/x/action.yml': composite({ run: 'npm ci', shell: 'bash' }),
    '.github/actions/yaml/action.yaml': composite({ run: 'npm ci', shell: 'bash' }),
    '.github/actions/outer/action.yml': composite({ uses: './.github/actions/x' }),
    '.github/actions/cache/action.yml': composite({ uses: 'actions/cache@v5' }),
    '.github/actions/clean/action.yml': composite({ uses: 'actions/checkout@v6' }, { run: 'echo ok', shell: 'bash' }),
    '.github/actions/self/action.yml': composite({ uses: './.github/actions/self' }),
    '.github/actions/js/action.yml': stringify({ runs: { using: 'node24', main: 'index.js' } }),
  };

  beforeEach(() => {
    for (const [path, text] of Object.entries(FIXTURES)) {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), text);
    }
  });

  /**
   * Writes a workflow holding one job `j` and reads what the guard finds.
   * @param job - The job, without `runs-on`.
   * @param workflow - Workflow-level fields beside `on` and `jobs`.
   * @returns The findings of every privileged job, by `file:job`.
   */
  function guard(
    job: Readonly<Record<string, unknown>>,
    workflow: Readonly<Record<string, unknown>> = {},
  ): Readonly<Record<string, readonly string[]>> {
    mkdirSync(join(work, '.github/workflows'), { recursive: true });
    const text = stringify({ on: 'push', ...workflow, jobs: { j: { 'runs-on': 'ubuntu-latest', ...job } } });
    writeFileSync(join(work, '.github/workflows/w.yml'), text);
    return privilegeFindings(work);
  }

  /**
   * Reads what the guard finds in a job that holds `packages: write`.
   * @param step - The job's one step.
   * @returns The job's findings.
   */
  function stepFindings(step: Readonly<Record<string, unknown>>): readonly string[] | undefined {
    return guard({ permissions: { packages: 'write' }, steps: [step] })['w.yml:j'];
  }

  it('finds package code in no privileged job on main', () => {
    const failing = Object.entries(privilegeFindings(ROOT)).filter(([, found]) => found.length > 0);

    expect(failing).toEqual([]);
  });

  it.each([
    'dependabot-auto-merge.yml:automerge',
    'dependabot-meta-render.yml:push',
    'dependency-bump.yml:publish',
    'docs.yml:deploy',
    'lockfile-refresh.yml:refresh',
    'release-please.yml:release-please',
    'release-please.yml:update-badge',
    'release.yml:build',
    'release.yml:publish',
  ])('checks %s on main and finds nothing', (job) => {
    expect(privilegeFindings(ROOT)[job]).toEqual([]);
  });

  it.each([
    ['RELEASE_TOKEN', { env: { T: '${{ secrets.RELEASE_TOKEN }}' } }, {}],
    ['GIST_SECRET in upper case', { env: { T: '${{ SECRETS.GIST_SECRET }}' } }, {}],
    ['a secret by index', { env: { T: "${{ secrets['ANY'] }}" } }, {}],
    ['the whole secrets context', { env: { T: '${{ toJSON(secrets) }}' } }, {}],
    ['the whole secrets context over several lines', { env: { T: '${{ toJSON(\n  secrets\n) }}' } }, {}],
    ['every secret through a filter', { env: { T: '${{ toJSON(secrets.*) }}' } }, {}],
    ['every secret joined', { env: { T: "${{ join(secrets.*, ',') }}" } }, {}],
    ['the whole secrets context after a quoted brace', { env: { T: "${{ format('}}', toJSON(secrets)) }}" } }, {}],
    ['RELEASE_TOKEN in the workflow env', {}, { env: { T: '${{ secrets.RELEASE_TOKEN }}' } }],
    ['packages: write', { permissions: { packages: 'write' } }, {}],
    ['contents: write', { permissions: { contents: 'write' } }, {}],
    ['id-token: write', { permissions: { 'id-token': 'write' } }, {}],
    ['pages: write', { permissions: { pages: 'write' } }, {}],
    ['write-all', { permissions: 'write-all' }, {}],
    ['packages: write in the workflow', {}, { permissions: { packages: 'write' } }],
    ['pages: write in the workflow', {}, { permissions: { pages: 'write' } }],
    ['write-all in the workflow', {}, { permissions: 'write-all' }],
  ])('treats a job that holds %s as privileged', (_case, job, workflow) => {
    expect(guard({ steps: [{ run: 'npm ci' }], ...job }, workflow)).toEqual({ 'w.yml:j': ['npm ci'] });
  });

  it('treats a job that hands DOCKERHUB_TOKEN to an action as privileged', () => {
    const login = { uses: 'docker/login-action@v4', with: { password: '${{ secrets.DOCKERHUB_TOKEN }}' } };

    expect(guard({ steps: [login, { run: 'npm ci' }] })).toEqual({ 'w.yml:j': ['npm ci'] });
  });

  it('reads an expression with an unclosed quote in linear time', () => {
    const unclosed = "${{ '" + "a''".repeat(25) + "a'' }}";
    const started = performance.now();
    const found = guard({ env: { T: unclosed }, steps: [{ run: 'npm ci' }] });

    expect({ found, fast: performance.now() - started < 1000 }).toEqual({ found: {}, fast: true });
  });

  it.each([
    ['another secret', { env: { T: '${{ secrets.SONAR_TOKEN }}' } }],
    ['a longer name that starts with a guarded one', { env: { T: '${{ secrets.RELEASE_TOKEN_OLD }}' } }],
    ['the word secrets outside an expression', { env: { T: 'no secrets here' }, steps: [{ name: 'Scan for secrets', run: 'npm ci' }] }],
    ['packages: read', { permissions: { packages: 'read' } }],
    ['read-all', { permissions: 'read-all' }],
    ['no secret', {}],
  ])('leaves a job that holds %s alone', (_case, job) => {
    expect(guard({ steps: [{ run: 'npm ci' }], ...job })).toEqual({});
  });

  it('refuses a privileged call to a reusable workflow, whose steps it cannot see', () => {
    const call = { uses: './.github/workflows/other.yml', secrets: 'inherit' };

    expect(guard(call)).toEqual({ 'w.yml:j': ['calls ./.github/workflows/other.yml'] });
  });

  it.each([
    ['npm ci', 'npm ci', ['npm ci']],
    ['npx', 'npx vitest run', ['npx vitest run']],
    ['node on inline code', 'node -e 1', ['node -e 1']],
    ['yarn', 'yarn install', ['yarn install']],
    ['pnpm', 'pnpm i', ['pnpm i']],
    ['corepack', 'corepack enable', ['corepack enable']],
    ['bun', 'bun install', ['bun install']],
    ['deno', 'deno run x.ts', ['deno run x.ts']],
    ['a quoted name', "n'p'm ci", ['npm ci']],
    ['an escaped name', 'n\\pm ci', ['npm ci']],
    ['an upper-case name', 'NPM ci', ['NPM ci']],
    ['npm by its full path', '/usr/bin/npm ci', ['npm ci']],
    ['a package binary', './node_modules/.bin/vitest', ['node_modules/.bin/vitest']],
    [
      'NODE_OPTIONS before a clean script',
      'NODE_OPTIONS=--import=x node scripts/ok.mjs',
      ['NODE_OPTIONS=--import=x node scripts/ok.mjs', 'node scripts/ok.mjs'],
    ],
    [
      'npm config before a lockfile-only command',
      'npm_config_global=true npm install x --package-lock-only --ignore-scripts',
      ['npm_config_global=true npm install x --package-lock-only --ignore-scripts', 'npm install x --package-lock-only --ignore-scripts'],
    ],
    ['an install without --ignore-scripts', 'npm install x --package-lock-only', ['npm install x --package-lock-only']],
    ['an update without --package-lock-only', 'npm update --ignore-scripts', ['npm update --ignore-scripts']],
    [
      'a flag turned back off',
      'npm update --package-lock-only --ignore-scripts --ignore-scripts=false',
      ['npm update --package-lock-only --ignore-scripts --ignore-scripts=false'],
    ],
    [
      'the lockfile turned off',
      'npm update --package-lock-only --ignore-scripts --no-package-lock',
      ['npm update --package-lock-only --ignore-scripts --no-package-lock'],
    ],
    [
      'a global install',
      'npm install -g x --package-lock-only --ignore-scripts',
      ['npm install -g x --package-lock-only --ignore-scripts'],
    ],
    [
      'a global location',
      'npm install x --location=global --package-lock-only --ignore-scripts',
      ['npm install x --location=global --package-lock-only --ignore-scripts'],
    ],
    ['a short alias', 'npm i x --package-lock-only --ignore-scripts', ['npm i x --package-lock-only --ignore-scripts']],
    [
      'a flag turned off by the next word',
      'npm install x --package-lock-only false --ignore-scripts',
      ['npm install x --package-lock-only false --ignore-scripts'],
    ],
    ['a short location flag', 'npm install x --package-lock-only --ignore-scripts -L global', ['npm install x --package-lock-only --ignore-scripts -L global']],
    ['bundled short flags', 'npm install x --package-lock-only --ignore-scripts -Eg', ['npm install x --package-lock-only --ignore-scripts -Eg']],
    ['flags after the option terminator', 'npm install -- x --package-lock-only --ignore-scripts', ['npm install -- x --package-lock-only --ignore-scripts']],
    ['a package named by a path', 'npm install ./x --package-lock-only --ignore-scripts', ['npm install ./x --package-lock-only --ignore-scripts']],
    [
      'a flag turned off on a continued line',
      'npm update --package-lock-only --ignore-scripts \\\n  --ignore-scripts=false',
      ['npm update --package-lock-only --ignore-scripts --ignore-scripts=false'],
    ],
    ['a second command', 'npm update --package-lock-only --ignore-scripts && npm ci', ['npm ci']],
    [
      'a command in a substitution',
      'npm update --package-lock-only --ignore-scripts $(npm ci)',
      ['npm update --package-lock-only --ignore-scripts $(npm ci', 'npm ci'],
    ],
    ['a command in a substitution after a clean script', 'node scripts/ok.mjs $(npm ci)', ['npm ci']],
    ['flags only in a comment', 'npm install x # --package-lock-only --ignore-scripts', ['npm install x']],
    ['a name in a message', 'echo "::warning::npm audit fix left advisories"', ['npm audit fix left advisories']],
    ['a flag before the script', 'node --import x scripts/ok.mjs', ['node --import x scripts/ok.mjs']],
    ['a script outside scripts and config', 'node tests/x.mjs', ['node tests/x.mjs']],
    ['a script path that climbs out', 'node scripts/../tests/x.mjs', ['node scripts/../tests/x.mjs']],
    ['a missing script', 'node scripts/missing.mjs', ['scripts/missing.mjs does not exist']],
    ['a script that imports a package', 'node scripts/pkg.mjs', ['scripts/pkg.mjs imports yaml']],
    ['a script that imports one through another', 'node scripts/via.mjs', ['scripts/pkg.mjs imports yaml']],
    ['a script with a computed import', 'node scripts/computed.mjs', ['scripts/computed.mjs imports a computed specifier']],
    ['a script that requires a package', 'node config/required.mjs', ['config/required.mjs imports left-pad']],
    ['a script that can register loaders', 'node scripts/hooks.mjs', ['scripts/hooks.mjs imports node:module']],
    ['a script that imports from outside the repository', 'node scripts/up.mjs', ['scripts/up.mjs imports ../../outside.mjs']],
    ['a script whose import climbs out of the repository as a URL', 'node scripts/climb.mjs', ['scripts/climb.mjs imports ./%2e%2e/../../scripts/ok.mjs']],
    ['a script that imports from node_modules', 'node scripts/nm.mjs', ['scripts/nm.mjs imports ../node_modules/ms/index.js']],
    ['a script inside node_modules', 'node scripts/node_modules/x/index.mjs', ['node scripts/node_modules/x/index.mjs', 'node_modules/x/index.mjs']],
    ['a script that imports a CommonJS file', 'node scripts/cjs.mjs', ['scripts/cjs.mjs imports ./helper.cjs']],
    ['a script that calls module.require', 'node scripts/module-require.mjs', ['scripts/module-require.mjs imports yaml']],
    ['a script that calls require by a quoted name', 'node scripts/element-require.mjs', ['scripts/element-require.mjs imports yaml']],
    ['a script after env -C', 'env -C nested node scripts/ok.mjs', ['node scripts/ok.mjs']],
    ['a script that loads the module built-in at run time', 'node scripts/builtin.mjs', ['scripts/builtin.mjs imports module']],
    [
      'a script that loads a built-in by a bare name',
      'node scripts/builtin-name.mjs',
      ['scripts/builtin-name.mjs imports a computed specifier', 'scripts/builtin-name.mjs imports node:module'],
    ],
    ['a script that calls a loader in parentheses', 'node scripts/paren-loader.mjs', ['scripts/paren-loader.mjs imports module']],
    ['a script that calls a loader through call', 'node scripts/call-loader.mjs', ['scripts/call-loader.mjs imports a computed specifier']],
    ['a script that calls a loader by another name', 'node scripts/alias-loader.mjs', ['scripts/alias-loader.mjs imports a computed specifier']],
    ['a relative script after a change of directory', 'cd nested && node scripts/ok.mjs', ['node scripts/ok.mjs']],
    ['a relative script after pushd', 'pushd nested; node scripts/ok.mjs', ['node scripts/ok.mjs']],
    ['a name split by a continued line', 'np\\\nm ci', ['npm ci']],
    ['a name split by a continued line after a quoted hash', 'x="#"; n\\\npm ci', ['npm ci']],
    ['a command after a comment that ends in a backslash', '# note x\\\nnpm ci', ['npm ci']],
    ['a split name after a comment that ends in a backslash', '# note x\\\nn\\\npm ci', ['npm ci']],
    ['a command after an escaped backslash at a line end', 'echo a\\\\\nnpm ci', ['npm ci']],
    [
      'a command after a lockfile-only one that ends in an escaped backslash',
      'npm install x --package-lock-only --ignore-scripts \\\\\nnpm ci',
      ['npm install x --package-lock-only --ignore-scripts', 'npm ci'],
    ],
    [
      'a command after a lockfile-only one that ends in a backslash before a carriage return',
      'npm install x --package-lock-only --ignore-scripts \\\r\nnpm ci',
      ['npm install x --package-lock-only --ignore-scripts \r', 'npm ci'],
    ],
    ['a name split by an empty ANSI-C string', "n$''pm ci", ['npm ci']],
    ['a name spelled by an ANSI-C escape', "$'\\x6e'pm ci", ["escapes in $'\\x6e'"]],
    ['a change of directory split by a continued line', 'c\\\nd nested && node scripts/ok.mjs', ['node scripts/ok.mjs']],
    [
      'a change of directory seen only with a comment before a script seen only without one',
      '# note x\\\ncd nested\ny="#"; n\\\n' + 'ode scripts/ok.mjs',
      ['node scripts/ok.mjs'],
    ],
    ['flags in one quoted word', 'npm install x "--package-lock-only --ignore-scripts"', ['npm install x --package-lock-only --ignore-scripts']],
    ['flags joined by an escaped space', 'npm install x --package-lock-only\\ --ignore-scripts', ['npm install x --package-lock-only --ignore-scripts']],
    [
      'flags joined by a no-break space',
      'npm install x --package-lock-only\u00a0--ignore-scripts',
      ['npm install x --package-lock-only\u00a0--ignore-scripts'],
    ],
    ['a flag with a hash glued on', 'npm install x --package-lock-only --ignore-scripts#', ['npm install x --package-lock-only --ignore-scripts#']],
    [
      'a flag from a backtick substitution',
      'npm install x --package-lock-only --ignore-scripts `echo --ignore-scripts=false`',
      ['npm install x --package-lock-only --ignore-scripts `echo --ignore-scripts=false`'],
    ],
    [
      'a flag after a redirection',
      'npm update --package-lock-only --ignore-scripts &>/dev/null --ignore-scripts=false',
      ['npm update --package-lock-only --ignore-scripts &>/dev/null --ignore-scripts=false'],
    ],
    [
      'flags appended by xargs',
      'echo --ignore-scripts=false | xargs npm install x --package-lock-only --ignore-scripts',
      ['npm install x --package-lock-only --ignore-scripts'],
    ],
    [
      'xargs after an escaped separator',
      'printf -- --ignore-scripts=false | xargs -d \\; npm update --package-lock-only --ignore-scripts',
      ['npm update --package-lock-only --ignore-scripts'],
    ],
    ['a script path glued to a quoted word', "node scripts/ok.mjs' x'", ['node scripts/ok.mjs x']],
    [
      'a release-age window that is not a number',
      'npm update --package-lock-only --ignore-scripts --min-release-age=soon',
      ['npm update --package-lock-only --ignore-scripts --min-release-age=soon'],
    ],
    [
      'a release-age exemption named by a path',
      'npm update --package-lock-only --ignore-scripts --min-release-age-exclude=./x',
      ['npm update --package-lock-only --ignore-scripts --min-release-age-exclude=./x'],
    ],
  ])('refuses %s in a privileged run step', (_case, run, expected) => {
    expect(stepFindings({ run })).toEqual(expected);
  });

  /** Run scripts the guard allows in a privileged job. */
  const ALLOWED_RUNS = [
    'npm update --package-lock-only --ignore-scripts',
    'npm audit fix --package-lock-only --ignore-scripts',
    `npm audit fix --package-lock-only --ignore-scripts --min-release-age=${MIN_RELEASE_AGE_DAYS} --min-release-age-exclude=${ALWAYS_AGE_EXEMPT}`,
    'npm install x@1 --save-exact --package-lock-only --ignore-scripts',
    'npm update --package-lock-only \\\n  --ignore-scripts',
    'node scripts/ok.mjs --check',
    'node "${GITHUB_WORKSPACE}/config/ok.mjs"',
    'node $GITHUB_WORKSPACE/config/ok.mjs',
    'if ! out=$(node scripts/ok.mjs); then exit 1; fi',
    'node scripts/cycle-a.mjs',
    'npm install @types/node --package-lock-only --ignore-scripts',
    'node scripts/node.mjs',
    '(cd nested && node "${GITHUB_WORKSPACE}/config/ok.mjs")',
  ];

  it.each(ALLOWED_RUNS)('allows %s in a privileged run step', (run) => {
    expect(stepFindings({ run })).toEqual([]);
  });

  it.each([
    ['its own working directory', { 'working-directory': 'nested' }, {}, {}],
    ['a job default working directory', {}, { defaults: { run: { 'working-directory': 'nested' } } }, {}],
    ['a workflow default working directory', {}, {}, { defaults: { run: { 'working-directory': 'nested' } } }],
  ])('refuses a relative script in a privileged step with %s', (_case, step, job, workflow) => {
    const steps = [{ run: 'node scripts/ok.mjs', ...step }];

    expect(guard({ permissions: { packages: 'write' }, steps, ...job }, workflow)['w.yml:j']).toEqual(['node scripts/ok.mjs']);
  });

  it('allows a workspace script in a privileged step with its own working directory', () => {
    const step = { run: 'node "${GITHUB_WORKSPACE}/config/ok.mjs"', 'working-directory': 'nested' };

    expect(stepFindings(step)).toEqual([]);
  });

  it.each([
    ['a node shell', { run: 'console.log(1)', shell: 'node {0}' }, ['shell node {0}']],
    ['a PowerShell shell, which the guard cannot read as bash', { run: 'Set-Location nested; node scripts/ok.mjs', shell: 'pwsh' }, ['shell pwsh']],
    ['NODE_OPTIONS in its env', { run: 'echo', env: { NODE_OPTIONS: '--import=x' } }, ['env NODE_OPTIONS']],
    ['npm config in its env', { run: 'echo', env: { npm_config_global: 'true' } }, ['env npm_config_global']],
    ['package binaries on its PATH', { run: 'echo', env: { PATH: './node_modules/.bin:/usr/bin' } }, ['env PATH']],
  ])('refuses a privileged step with %s', (_case, step, expected) => {
    expect(stepFindings(step)).toEqual(expected);
  });

  it.each([
    ['NODE_OPTIONS in the job env', { env: { NODE_OPTIONS: '--import=x' } }, {}, ['env NODE_OPTIONS']],
    ['NODE_OPTIONS in the workflow env', {}, { env: { NODE_OPTIONS: '--import=x' } }, ['env NODE_OPTIONS']],
    ['a node default shell in the job', { defaults: { run: { shell: 'node {0}' } } }, {}, ['shell node {0}']],
    ['a node default shell in the workflow', {}, { defaults: { run: { shell: 'node {0}' } } }, ['shell node {0}']],
    ['an sh default shell in the job', { defaults: { run: { shell: 'sh' } } }, {}, ['shell sh']],
    [
      'a Windows runner, whose default shell is PowerShell',
      { 'runs-on': 'windows-latest', steps: [{ run: 'Set-Location nested; node scripts/ok.mjs' }] },
      {},
      ['runs on windows-latest'],
    ],
    ['a runner chosen by an expression', { 'runs-on': '${{ matrix.runner }}' }, {}, ['runs on ${{ matrix.runner }}']],
    ['an Ubuntu runner an expression completes', { 'runs-on': 'ubuntu-${{ inputs.runner }}' }, {}, ['runs on ubuntu-${{ inputs.runner }}']],
    [
      'a runner that is more than one matrix value',
      { 'runs-on': '${{ matrix.runner || inputs.runner }}', strategy: { matrix: { runner: ['ubuntu-24.04'] } } },
      {},
      ['runs on ${{ matrix.runner || inputs.runner }}'],
    ],
    ['a self-hosted runner list', { 'runs-on': ['self-hosted', 'linux'] }, {}, ['runs on ["self-hosted","linux"]']],
    ['a container with NODE_OPTIONS in its env', { container: { image: 'node:22', env: { NODE_OPTIONS: '--import=x' } } }, {}, ['runs in a container']],
    ['a container named by its image', { container: 'node:22' }, {}, ['runs in a container']],
    ['service containers', { services: { db: { image: 'postgres:17' } } }, {}, ['starts service containers']],
  ])('refuses a privileged job with %s', (_case, job, workflow, expected) => {
    const found = guard({ permissions: { packages: 'write' }, steps: [{ run: 'echo' }], ...job }, workflow);

    expect(found['w.yml:j']).toEqual(expected);
  });

  /**
   * Reads what the guard finds in a privileged job that runs on `${{ matrix.runner }}`.
   * @param matrix - The job's `strategy.matrix`.
   * @param strategy - The rest of the job's `strategy`.
   * @returns The job's findings.
   */
  function matrixRunnerFindings(matrix: unknown, strategy: Readonly<Record<string, unknown>> = {}): readonly string[] | undefined {
    const job = { permissions: { packages: 'write' }, 'runs-on': '${{ matrix.runner }}', strategy: { ...strategy, matrix }, steps: [{ run: 'echo' }] };
    return guard(job)['w.yml:j'];
  }

  it.each([
    ['listed', { runner: ['ubuntu-24.04', 'ubuntu-24.04-arm'] }],
    ['included', { include: [{ arch: 'amd64', runner: 'ubuntu-24.04' }, { arch: 'arm64', runner: 'ubuntu-24.04-arm' }] }],
  ])('allows a privileged job on a matrix runner whose %s values are all Ubuntu', (_case, matrix) => {
    expect(matrixRunnerFindings(matrix)).toEqual([]);
  });

  it.each([
    ['an included value that is not Ubuntu', { include: [{ runner: 'ubuntu-24.04' }, { runner: 'windows-latest' }] }],
    ['a listed value that is not Ubuntu', { runner: ['ubuntu-24.04', 'macos-15'] }],
    ['a value that is a label list', { include: [{ runner: ['self-hosted', 'linux'] }] }],
    ['no value for the key', { include: [{ arch: 'amd64' }] }],
    ['a listed value under another spelling of the key', { runner: ['ubuntu-24.04'], RUNNER: ['windows-latest'] }],
    ['an included value under another spelling of the key', { include: [{ runner: 'ubuntu-24.04' }, { Runner: 'windows-latest' }] }],
    ['entries under another spelling of include', { runner: ['ubuntu-24.04'], Include: [{ runner: 'windows-latest' }] }],
    ['values read from an expression', { runner: '${{ fromJSON(inputs.runners) }}' }],
    ['entries read from an expression', { include: '${{ fromJSON(inputs.legs) }}' }],
    ['an entry read from an expression', { include: ['${{ fromJSON(inputs.leg) }}'] }],
    ['the whole matrix read from an expression', '${{ fromJSON(inputs.matrix) }}'],
    ['a listed Ubuntu value an expression completes', { runner: ['ubuntu-${{ inputs.runner }}'] }],
    ['an included Ubuntu value an expression completes', { include: [{ runner: 'ubuntu-${{ inputs.runner }}' }] }],
    ['a matrix key that is an expression', { runner: ['ubuntu-24.04'], "${{ 'include' }}": [{ runner: 'windows-latest' }] }],
    ['an entry key that is an expression', { include: [{ runner: 'ubuntu-24.04' }, { "${{ 'runner' }}": 'windows-latest' }] }],
  ])('refuses a privileged job on a matrix runner with %s', (_case, matrix) => {
    expect(matrixRunnerFindings(matrix)).toEqual(['runs on ${{ matrix.runner }}']);
  });

  it('refuses a privileged job on a matrix runner whose strategy has a key that is an expression', () => {
    const strategy = { '${{ insert }}': '${{ fromJSON(inputs.strategy) }}' };

    expect(matrixRunnerFindings({ runner: ['ubuntu-24.04'] }, strategy)).toEqual(['runs on ${{ matrix.runner }}']);
  });

  it.each([
    ['scripts/encoded.mjs', './%6eode_modules/ran/index.mjs'],
    ['scripts/query.mjs', './node_modules/ran/index.mjs?/../../../ok.mjs'],
    ['scripts/fragment.mjs', './node_modules/ran/index.mjs#/../../../ok.mjs'],
  ])('refuses %s, whose import node reads as a URL into package code', (script, specifier) => {
    const ran = spawnSync(process.execPath, [script], { cwd: work, encoding: 'utf8' }).stdout;

    expect({ ran, found: stepFindings({ run: `node ${script}` }) }).toEqual({ ran: 'package code ran', found: [`${script} imports ${specifier}`] });
  });

  it.each([
    ['an unlisted action', 'actions/cache@v5', ['uses actions/cache@v5']],
    ['a container action', 'docker://node:26', ['uses docker://node:26']],
    ['an action of this repository by remote ref', `${REPO}/.github/actions/clean@main`, [`uses ${REPO}/.github/actions/clean@main`]],
    ['a local action that runs npm', './.github/actions/x', ['.github/actions/x: npm ci']],
    ['a local action spelled oddly', './.github/actions/z/../x/', ['.github/actions/x: npm ci']],
    ['a local action defined in action.yaml', './.github/actions/yaml', ['.github/actions/yaml: npm ci']],
    ['a local action inside another', './.github/actions/outer', ['.github/actions/outer: .github/actions/x: npm ci']],
    ['a local action that uses an unlisted action', './.github/actions/cache', ['.github/actions/cache: uses actions/cache@v5']],
    ['a local JavaScript action', './.github/actions/js', ['.github/actions/js runs node24']],
    ['a missing local action', './.github/actions/none', ['.github/actions/none has no action.yml']],
    ['a local action outside the repository', './../x', ['../x is outside the repository']],
    ['a local action inside node_modules', './node_modules/x', ['node_modules/x is outside the repository']],
    ['a local action that runs a relative script elsewhere', './.github/actions/wd', ['.github/actions/wd: node scripts/ok.mjs']],
  ])('refuses %s in a privileged job', (_case, uses, expected) => {
    expect(stepFindings({ uses })).toEqual(expected);
  });

  it.each([
    ['a listed action', 'actions/checkout@v6'],
    ['a clean local action', './.github/actions/clean'],
    ['a local action that runs itself', './.github/actions/self'],
  ])('allows %s in a privileged job', (_case, uses) => {
    expect(stepFindings({ uses })).toEqual([]);
  });

  describe.runIf(CAN_RUN)('as bash runs it', () => {
    /** Repository scripts that import only built-ins. */
    const CLEAN_SCRIPTS = new Set(['scripts/ok.mjs', 'config/ok.mjs', 'scripts/cycle-a.mjs', 'scripts/node.mjs']);

    /** Records a call: the tool's name, its folder and its arguments, each ended by a NUL, then a 0x01. */
    const FAKE_TOOL = "#!/usr/bin/env bash\n{ printf '%s\\0' \"${0##*/}\" \"$PWD\" \"$@\"; printf '\\1'; } >> \"$ORACLE_CALLS\"\n";

    /** Ways to write nothing inside a word, each of which bash removes. */
    const SPLITTERS = ["''", '""', "$''", '$""', '\\', '\\\n'];

    /** Lines before a command that a reader of continued lines can get wrong. */
    const CONTEXTS = ['', 'x="#"; ', '# note x\\\n', 'echo a\\\\\n'];

    /** Commands that run package code: a word to split, then the rest. */
    const TARGETS = [
      ['npm', ' ci'],
      ['node', ' tests/x.mjs'],
      ['cd', ' nested && node scripts/ok.mjs'],
    ];

    /** Each target, whole and split after its first letter by every splitter, after every context. */
    const SPELLINGS = CONTEXTS.flatMap((context) =>
      TARGETS.flatMap(([word = '', rest = '']) =>
        ['', ...SPLITTERS].map((splitter) => context + word.slice(0, 1) + splitter + word.slice(1) + rest),
      ),
    );

    /** Commands whose `>|`, `>&` or case-pattern `)` a reader of operators can get wrong. */
    const OPERATORS = [
      'printf -- --ignore-scripts=false | xargs >| if npm update --package-lock-only --ignore-scripts\n',
      'printf -- --ignore-scripts=false | xargs >& if npm update --package-lock-only --ignore-scripts\n',
      'case x in x)cd nested;; esac\nnode scripts/ok.mjs\n',
    ];

    let tools = '';

    beforeAll(() => {
      tools = mkdtempSync(join(tmpdir(), 'workflow-gates-tools-'));
      for (const tool of ['npm', 'npx', 'node', 'yarn', 'pnpm', 'corepack', 'bun', 'deno']) writeExecutable(join(tools, tool), FAKE_TOOL);
    });

    afterAll(() => {
      rmSync(tools, { recursive: true, force: true });
    });

    /**
     * Runs a script in bash with every package tool faked.
     * @param run - The script.
     * @returns Each call of a package tool: its name, its folder and its arguments.
     */
    function bashCalls(run: string): string[][] {
      const root = realpathSync(work);
      const calls = join(root, 'calls');
      writeFileSync(join(root, 'run.sh'), run);
      writeFileSync(calls, '');
      const env = { PATH: `${tools}:${process.env.PATH ?? ''}`, GITHUB_WORKSPACE: root, ORACLE_CALLS: calls };
      spawnSync('bash', ['run.sh'], { cwd: root, env, timeout: 10_000 });
      const records = readFileSync(calls, 'utf8').split('\u0001').filter((record) => record !== '');
      return records.map((record) => record.split('\0').slice(0, -1));
    }

    /**
     * Reports whether a call is one a privileged job may make.
     * @param call - The tool's name, its folder and its arguments, as bash passed them.
     * @returns Whether it is a lockfile-only npm command, or node on a repository script that imports only built-ins.
     */
    function isAllowedCall([tool, folder = '', ...args]: readonly string[]): boolean {
      if (tool === 'node') return CLEAN_SCRIPTS.has(relative(realpathSync(work), resolve(folder, args[0] ?? '')));
      const verb = args[0] === 'audit' && args[1] === 'fix' ? 2 : Number(args[0] === 'update' || args[0] === 'install');
      const words = args.slice(verb);
      const flag = /^--(?:package-lock-only|ignore-scripts|save-exact|no-audit|no-fund|min-release-age=\d+|min-release-age-exclude=(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*)$/;
      const spec = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?:@[\w.^~+-]+)?$/i;
      const known = words.every((word) => flag.test(word) || (spec.test(word) && !/^(?:true|false)$/i.test(word)));
      return tool === 'npm' && verb > 0 && known && words.includes('--package-lock-only') && words.includes('--ignore-scripts');
    }

    it.each(ALLOWED_RUNS)('runs only allowed calls for %j', (run) => {
      const calls = bashCalls(run);

      expect({ ran: calls.length > 0, refused: calls.filter((call) => !isAllowedCall(call)) }).toEqual({ ran: true, refused: [] });
    });

    it.each([...SPELLINGS, ...OPERATORS])('refuses %j, which runs package code', (run) => {
      const ranPackageCode = bashCalls(run).some((call) => !isAllowedCall(call));

      expect({ ranPackageCode, refused: (stepFindings({ run }) ?? []).length > 0 }).toEqual({ ranPackageCode: true, refused: true });
    });
  });
});

describe('dependency bump pushes only what a job without package code settled', () => {
  const workflow = parse(readFileSync(join(ROOT, '.github/workflows/dependency-bump.yml'), 'utf8')) as {
    jobs: Record<string, IJob>;
  };

  /**
   * Reads a job, or an empty one when the workflow has none by that id.
   * @param id - Job id.
   * @returns The job.
   */
  const job = (id: string): IJob => workflow.jobs[id] ?? { steps: [] };
  const prepare = job('prepare');
  const publish = job('publish');

  /**
   * Finds the first step whose script matches.
   * @param from - Workflow job.
   * @param pattern - What the step's `run:` must match.
   * @returns The step's index, or -1.
   */
  const stepRunning = (from: IJob, pattern: RegExp): number => from.steps.findIndex((step) => pattern.test(step.run ?? ''));

  it('runs no package code in prepare, where npm only reads the registry, so its outputs can be trusted', () => {
    const installers = prepare.steps
      .flatMap((step) => (step.run ?? '').split('\n'))
      .map((line) => line.trim())
      .filter((line) => !/^(?:#|echo\b)/.test(line) && /(?<![\w.-])(?:npm|npx|yarn|pnpm|corepack|bun|deno)(?![\w-])/.test(line));
    const actions = prepare.steps.flatMap((step) => (step.uses === undefined ? [] : [step.uses.replace(/@.*$/, '')]));

    expect(installers).toEqual([
      'raw="$(npm view "${PACKAGE}@${VERSION}" version --json)"',
      'npm install "${PACKAGE}@${RESOLVED}" "${SAVE_FLAG}" "${PREFIX_FLAG}" --package-lock-only --ignore-scripts --no-audit --no-fund',
    ]);
    expect(actions.filter((action) => !['actions/checkout', 'actions/setup-node', 'actions/upload-artifact'].includes(action))).toEqual([]);
  });

  it('pushes the base, branch and title prepare settled, never an output of the job that runs package code', () => {
    const text = JSON.stringify(publish);

    expect(text).not.toMatch(/needs\.generate\.outputs/);
    for (const output of ['base', 'branch', 'title', 'resolved']) {
      expect(text).toContain(`needs.prepare.outputs.${output}`);
    }
  });

  it('commits only a patch the verifier accepted against the files prepare settled', () => {
    const target = publish.steps.find((step) => step.with?.path === 'target');
    const digest = stepRunning(publish, /sha256sum --check --strict/);
    const verify = stepRunning(publish, /verify-bump-patch\.mjs" --mode dependency-bump\b/);
    const commit = stepRunning(publish, /git commit\b/);
    const downloads = publish.steps.flatMap((step, index) => (step.uses?.startsWith('actions/download-artifact@') ? [index] : []));

    expect(target?.with?.ref).toBe('${{ needs.prepare.outputs.base }}');
    expect(publish.steps[digest]?.env).toEqual(
      expect.objectContaining({ MANIFEST_SHA: '${{ needs.prepare.outputs.manifest }}', LOCKFILE_SHA: '${{ needs.prepare.outputs.lockfile }}' }),
    );
    expect(publish.steps[digest]?.run).toContain('"${RUNNER_TEMP}/expected"');
    expect(publish.steps[verify]?.run).toContain('--expect "${RUNNER_TEMP}/expected"');
    expect(digest).toBeLessThan(verify);
    expect(verify).toBeLessThan(commit);
    expect(downloads).toHaveLength(2);
    expect(Math.max(...downloads)).toBeLessThan(digest);
    for (const step of [publish.steps[digest], publish.steps[verify]]) {
      expect(step?.if).toBeUndefined();
      expect(step?.['continue-on-error']).toBeUndefined();
    }
  });

  it('hands the token to one step, which keeps it out of every URL and argument', () => {
    const holders = publish.steps.filter((step) =>
      [...JSON.stringify(step).matchAll(/\$\{\{(.*?)\}\}/g)].some(([, body]) => SECRET_READ.test(body ?? '')),
    );
    const script = holders[0]?.run ?? '';

    expect(holders).toHaveLength(1);
    expect(holders[0]?.env?.GH_TOKEN).toBe('${{ secrets.RELEASE_TOKEN }}');
    expect(script).not.toMatch(/https:\/\/[^\s"]*@/);
    expect(script).not.toMatch(/\s-c\s+["']?http\./);
    expect(script).toMatch(/GIT_CONFIG_VALUE_0=/);
  });
});

describe('meta render pushes only what a job without package code settled', () => {
  const workflow = parse(readFileSync(join(ROOT, '.github/workflows/dependabot-meta-render.yml'), 'utf8')) as {
    jobs: Record<string, IJob>;
  };

  /**
   * Reads a job, or an empty one when the workflow has none by that id.
   * @param id - Job id.
   * @returns The job.
   */
  const job = (id: string): IJob => workflow.jobs[id] ?? { steps: [] };
  const resolver = job('resolve');
  const push = job('push');

  /**
   * Finds the first step whose script matches.
   * @param from - Workflow job.
   * @param pattern - What the step's `run:` must match.
   * @returns The step's index, or -1.
   */
  const stepRunning = (from: IJob, pattern: RegExp): number => from.steps.findIndex((step) => pattern.test(step.run ?? ''));

  it('resolves the pull request with no checkout, package tool or secret, so its outputs can be trusted', () => {
    const scripts = resolver.steps.map((step) => step.run ?? '').join('\n');

    expect(resolver.steps.flatMap((step) => (step.uses === undefined ? [] : [step.uses]))).toEqual([]);
    expect(scripts).not.toMatch(/(?<![\w.-])(?:npm|npx|node|yarn|pnpm|corepack|bun|deno)(?![a-z0-9-])/i);
    expect(JSON.stringify(resolver)).not.toMatch(/\bsecrets\b/);
    expect(Object.keys(resolver.outputs ?? {}).sort()).toEqual(['head_ref', 'head_sha', 'number', 'skip']);
  });

  it('pushes the head and branch resolve settled, never an output of the job that runs package code', () => {
    const target = push.steps.find((step) => step.with?.path === 'target');
    const text = JSON.stringify(push);

    expect(text).not.toMatch(/needs\.render\.outputs/);
    expect(target?.with?.ref).toBe('${{ needs.resolve.outputs.head_sha }}');
    expect(text).toContain('needs.resolve.outputs.head_ref');
  });

  it('commits only a render the verifier accepted', () => {
    const verify = stepRunning(push, /verify-bump-patch\.mjs" --mode meta-render\b/);
    const commit = stepRunning(push, /git commit\b/);
    const downloads = push.steps.flatMap((step, index) => (step.uses?.startsWith('actions/download-artifact@') ? [index] : []));

    expect(verify).toBeGreaterThan(-1);
    expect(verify).toBeLessThan(commit);
    expect(downloads).toEqual([expect.any(Number)]);
    expect(downloads[0]).toBeLessThan(verify);
    expect(push.steps[verify]?.if).toBeUndefined();
    expect(push.steps[verify]?.['continue-on-error']).toBeUndefined();
  });

  it('hands the token only to the push and the review request, and keeps it out of every URL and argument', () => {
    const holders = push.steps.filter((step) =>
      [...JSON.stringify(step).matchAll(/\$\{\{(.*?)\}\}/g)].some(([, body]) => SECRET_READ.test(body ?? '')),
    );
    const pushing = holders.find((step) => /\bgit push\b/.test(step.run ?? ''))?.run ?? '';

    expect(holders.map((step) => step.env?.GH_TOKEN)).toEqual(['${{ secrets.RELEASE_TOKEN }}', '${{ secrets.RELEASE_TOKEN }}']);
    expect(pushing).not.toMatch(/https:\/\/[^\s"]*@/);
    expect(pushing).not.toMatch(/\s-c\s+["']?http\./);
    expect(pushing).toMatch(/GIT_CONFIG_VALUE_0=/);
  });
});

describe('release please publishes test counts without running package code beside the gist secret', () => {
  const workflow = parse(readFileSync(join(ROOT, '.github/workflows/release-please.yml'), 'utf8')) as {
    jobs: Record<string, IJob>;
  };
  const badge = workflow.jobs['update-badge'] ?? { steps: [] };
  const check: IStep = badge.steps.find((step) => step.run !== undefined) ?? {};

  it('takes the counts from the job that runs the tests, and checks them before any badge', () => {
    const messages = badge.steps.flatMap((step) => (step.uses?.startsWith('schneegans/dynamic-badges-action@') ? [step.with?.message] : []));

    expect(badge.needs).toBe('count-tests');
    expect(badge.steps.indexOf(check)).toBe(0);
    expect(check.env).toEqual({ UNIT: '${{ needs.count-tests.outputs.unit }}', E2E: '${{ needs.count-tests.outputs.e2e }}' });
    expect(messages).toEqual(['${{ needs.count-tests.outputs.unit }} passed', '${{ needs.count-tests.outputs.e2e }} passed']);
  });

  describe.skipIf(!CAN_RUN)('publishes only plain counts', () => {
    it.each([
      ['123', '4', 0],
      ['12 passed', '4', 1],
      ['123', '', 1],
      ['1234567', '4', 1],
      ['1\n2', '4', 1],
    ])('unit %j and e2e %j exit %i', (unit, e2e, status) => {
      expect(runStep(check, { env: { UNIT: unit, E2E: e2e } }).status).toBe(status);
    });
  });
});

describe('pip installs check every file they download against a hash', () => {
  const BUILD_INSTALL = 'pip install --require-hashes --only-binary :all: -r requirements-docs-build.txt';
  const DOCS_INSTALL = 'pip install --require-hashes --no-build-isolation -r requirements-docs.txt';
  const LOCKS = ['requirements-docs-build.txt', 'requirements-docs.txt'];
  const HASH = `--hash=sha256:${'a'.repeat(64)}`;

  /**
   * Writes a file into the scratch repository.
   * @param path - Repository-relative path.
   * @param text - File contents.
   */
  function write(path: string, text: string): void {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), text);
  }

  it('runs pip only as the two hash-checked docs installs, the build backend first, in both docs workflows and package.json', () => {
    expect(pipLines(ROOT)).toEqual(
      ['.github/workflows/docs.yml', '.github/workflows/pr.yml', 'package.json'].flatMap((source) => [
        { source, line: BUILD_INSTALL },
        { source, line: DOCS_INSTALL },
      ]),
    );
  });

  it.each(LOCKS)('installs from %s, a hash-pinned lock still matching its .in file', (lock) => {
    expect(lockFindings(ROOT, lock)).toEqual([]);
  });

  it('has git check out each lock with LF line ends, which its check requires, even with core.autocrlf', () => {
    const attributes = spawnSync('git', ['check-attr', 'text', 'eol', '--', ...LOCKS], { cwd: ROOT, encoding: 'utf8' });

    expect(attributes.stdout).toBe(LOCKS.map((lock) => `${lock}: text: set\n${lock}: eol: lf\n`).join(''));
  });

  it('reads workflow and action steps, package.json scripts, git hooks, shell scripts and container build files', () => {
    const install = 'pip install a';
    const steps = `      # ${install}\n      - uses: actions/setup-python@v6\n        with:\n          cache: pip\n      - run: ${install}\n`;
    write('.github/workflows/w.yml', `on: push\njobs:\n  j:\n    steps:\n${steps}`);
    write('.github/actions/x/action.yml', stringify({ runs: { using: 'composite', steps: [{ run: install, shell: 'bash' }] } }));
    write('package.json', JSON.stringify({ scripts: { a: `cd docs && ${install}` } }));
    write('Dockerfile', `FROM python\nRUN ${install}\n`);
    write('Containerfile', `FROM python\nRUN ${install}\n`);
    write('docker/app.dockerfile', `FROM python\nRUN ${install}\n`);
    write('docker/app.dockerfile.dockerignore', install);
    write('tests/e2e/local-stack/Dockerfile.overlay', `FROM python\nRUN ${install}\n`);
    write('.husky/pre-push', install);
    write('.husky/_/h.sh', install);
    write('scripts/y.sh', install);
    write('.github/scripts/s.bash', install);
    write('scripts/z.mjs', install);
    write('node_modules/p/install.sh', install);
    write('.git/hooks/x.sh', install);
    write('.venv/pyvenv.cfg', 'home = /usr/bin\n');
    write('.venv/lib/p/install.sh', install);

    expect(
      pipLines(work)
        .map(({ source, line }) => `${source}: ${line}`)
        .sort(),
    ).toEqual(
      [
        '.github/workflows/w.yml: pip install a',
        '.github/actions/x/action.yml: pip install a',
        'package.json: pip install a',
        'Dockerfile: RUN pip install a',
        'Containerfile: RUN pip install a',
        'docker/app.dockerfile: RUN pip install a',
        'tests/e2e/local-stack/Dockerfile.overlay: RUN pip install a',
        '.husky/pre-push: pip install a',
        '.husky/_/h.sh: pip install a',
        'scripts/y.sh: pip install a',
        '.github/scripts/s.bash: pip install a',
      ].sort(),
    );
  });

  it('finds pip under each name it runs by, and no word that only starts or ends with pip', () => {
    const found = [
      'pip3 install a; pip3.12 install b',
      'python3 -m pip install c',
      'uv pip install d',
      'pipx install e',
      'pipenv install f',
      'pip-compile --generate-hashes r.in',
      'curl -sS https://bootstrap.pypa.io/get-pip.py | python3',
      `${BUILD_INSTALL} \\`,
    ];
    const ignored = ['set -o pipefail', 'python3 -m ensurepip', 'pip_cache=1'];
    write('scripts/x.sh', [...ignored, 'cd docs && pip install -r r.txt', ...found, '  -r more.txt'].join('\n'));

    expect(pipLines(work).map(({ line }) => line)).toEqual(['pip install -r r.txt', ...found]);
  });

  it('finds each line of a lock that is not a comment or a package pinned with == and its hashes, as pip-compile writes them', () => {
    const pinned = ['#', 'kept==1.0 \\', `    ${HASH} \\`, `    ${HASH}`, '    # via -r r.in', `inline==1.0rc1.post2.dev3 ${HASH}`];
    const faulty = [
      'bare==1.0',
      `ranged>=1.0 ${HASH}`,
      `wild==1.* ${HASH}`,
      `archive==1.0.zip ${HASH}`,
      `env==\${V} ${HASH}`,
      `extra[x]==1.0 ${HASH}`,
      `marked==1.0 ; python_version < "3.13" ${HASH}`,
      '--extra-index-url https://example.test',
      'cut==1.0 \\',
    ];
    const hashAfterComment = `    ${HASH}`;
    const optionAfterComment = `    ${HASH} --no-binary :all:`;
    const comments = ['# a comment ends the line pip joins', hashAfterComment, '# even one ending in \\', optionAfterComment];
    write('r.in', '');
    write('r.txt', [...pinned, ...faulty, ...comments, ''].join('\n'));

    const expected = [...faulty, hashAfterComment, optionAfterComment];
    expect(lockFindings(work, 'r.txt')).toEqual(expected.map((line) => `r.txt: ${line} is not a comment or a hash-pinned package`));
  });

  it('finds each pin of the .in file that its lock does not pin at the same version, and each .in line that is no such pin', () => {
    write('r.in', '# toolchain\n# held for the docs\r\n\nKept_Pkg==1.0\r\nmoved==2.0  # held back\r\ngone==3.0 # dropped\nloose>=1\n-r base.in\n');
    write('r.txt', `kept-pkg==1.0 ${HASH}\nmoved==1.0 ${HASH}\n`);

    expect(lockFindings(work, 'r.txt')).toEqual([
      'r.txt: does not pin moved at 2.0, as r.in does',
      'r.txt: does not pin gone at 3.0, as r.in does',
      'r.in: loose>=1 is not a package pinned with ==',
      'r.in: -r base.in is not a package pinned with ==',
    ]);
  });

  it.each([
    ['a carriage return, at which pip also ends a line', `a==1.0 ${HASH}\r\n`, 'holds U+000D, not printable ASCII'],
    ['a line separator, at which pip also ends a line', `a==1.0 ${HASH}\u2028--no-binary :all:\n`, 'holds U+2028, not printable ASCII'],
    ['an encoding declaration, which pip decodes it with', `# -*- coding: utf-7 -*-\na==1.0 ${HASH}\n`, 'declares an encoding'],
  ])('rejects a lock holding %s', (_name, text, fault) => {
    write('r.in', 'a==1.0\n');
    write('r.txt', text);

    expect(lockFindings(work, 'r.txt')).toEqual([`r.txt: ${fault}`]);
  });

  it('reports a lock or .in file that is missing', () => {
    write('a.txt', '');
    write('b.in', '');

    expect([...lockFindings(work, 'a.txt'), ...lockFindings(work, 'b.txt')]).toEqual(['a.in: missing', 'b.txt: missing']);
  });
});
