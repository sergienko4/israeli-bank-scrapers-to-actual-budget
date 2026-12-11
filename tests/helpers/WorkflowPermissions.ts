/**
 * Reads which workflow jobs can write with the job token (`GITHUB_TOKEN`),
 * as Actions grants it: a job's own `permissions:` replace its workflow's,
 * which apply only to a job that sets none. A job with neither gets the
 * repository default, which no file shows, so it is reported as such.
 *
 * It also finds each such job that checks out with the token left in
 * `.git/config`, where every later step of the job can read it. Only
 * `persist-credentials: false`, written as a YAML boolean, leaves it out.
 * Checkouts inside the local composite actions a job runs count too. A job
 * that calls a reusable workflow of another repository is found as well,
 * since no file here shows that workflow's checkouts.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parse } from 'yaml';

/** Stands for the scopes a job with no `permissions:` at either level gets. */
const REPOSITORY_DEFAULT = 'repository default';

/** Fields of a workflow or action step this helper reads. */
interface IStep {
  readonly uses?: unknown;
  readonly with?: unknown;
}

/** Fields of a workflow job this helper reads. */
interface IJob {
  readonly permissions?: unknown;
  readonly steps?: readonly IStep[];
  readonly uses?: unknown;
}

/** Fields of a workflow this helper reads. */
interface IWorkflow {
  readonly permissions?: unknown;
  readonly jobs?: Readonly<Record<string, IJob>>;
}

/** Fields of an action definition this helper reads. */
interface IAction {
  readonly runs?: { readonly steps?: readonly IStep[] };
}

/** A job, named `file:job`, with the scopes its token can write. */
interface IJobWrites {
  readonly id: string;
  readonly job: IJob;
  readonly writes: readonly string[];
}

/**
 * Lists the scopes each job of a repository's workflows can write with the job token.
 * @param root - Repository root.
 * @returns Each job that can write, as `file:job`, with its scopes sorted.
 */
export function writeScopes(root: string): Readonly<Record<string, readonly string[]>> {
  return Object.fromEntries(writingJobs(root).map(({ id, writes }) => [id, writes]));
}

/**
 * Lists the jobs that can write with the job token and check out with it left in `.git/config`,
 * or hand it to a reusable workflow of another repository, whose checkouts no file here shows.
 * @param root - Repository root.
 * @returns Each such job as `file:job`.
 */
export function persistedTokenJobs(root: string): string[] {
  return writingJobs(root)
    .filter(({ job }) => callsRemoteWorkflow(job) || checkouts(root, job.steps ?? [], new Set()).some(persistsToken))
    .map(({ id }) => id);
}

/**
 * Reads every job of a repository's workflows that can write with the job token.
 * @param root - Repository root.
 * @returns Each such job with its write scopes, in workflow file name order.
 */
function writingJobs(root: string): IJobWrites[] {
  const names = readdirSync(join(root, '.github/workflows'))
    .filter((name) => /\.ya?ml$/.test(name))
    .sort((a, b) => a.localeCompare(b));
  return names.flatMap((name) => workflowJobs(root, name)).filter(({ writes }) => writes.length > 0);
}

/**
 * Reads each job of one workflow with the scopes its token can write.
 * @param root - Repository root.
 * @param name - Workflow file name.
 * @returns Every job of the workflow, whether or not it can write.
 */
function workflowJobs(root: string, name: string): IJobWrites[] {
  const workflow = parse(readFileSync(join(root, '.github/workflows', name), 'utf8')) as IWorkflow;
  return Object.entries(workflow.jobs ?? {}).map(([id, job]) => ({
    id: `${name}:${id}`,
    job,
    writes: writesOf(job.permissions === undefined ? workflow.permissions : job.permissions),
  }));
}

/**
 * Lists the scopes a `permissions:` value lets the job token write.
 * @param permissions - The value that applies to a job.
 * @returns The scopes set to `write`, sorted; a value other than a map or `read-all` as written; or the repository default when no value applies.
 */
function writesOf(permissions: unknown): string[] {
  if (permissions === undefined) return [REPOSITORY_DEFAULT];
  if (permissions === 'read-all') return [];
  if (!isRecord(permissions)) return [typeof permissions === 'string' ? permissions : JSON.stringify(permissions)];
  return Object.keys(permissions)
    .filter((scope) => permissions[scope] === 'write')
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Reports whether a job calls a reusable workflow of another repository.
 * A local one is a workflow file here, read with its own `permissions:`.
 * @param job - Workflow job.
 * @returns Whether its `uses:` names a workflow outside this repository.
 */
function callsRemoteWorkflow(job: IJob): boolean {
  return typeof job.uses === 'string' && !job.uses.startsWith('./');
}

/**
 * Collects the checkout steps a job runs, directly or through the local actions it calls.
 * @param root - Repository root.
 * @param steps - Steps of a job or a composite action.
 * @param seen - Action files already read, so an action that calls itself ends.
 * @returns Each checkout step.
 */
function checkouts(root: string, steps: readonly IStep[], seen: Set<string>): IStep[] {
  return steps.flatMap((step) => {
    if (typeof step.uses !== 'string') return [];
    if (step.uses.startsWith('./')) return localCheckouts(root, step.uses, seen);
    return step.uses.toLowerCase().startsWith('actions/checkout@') ? [step] : [];
  });
}

/**
 * Collects the checkout steps of a local action.
 * @param root - Repository root.
 * @param path - The action's `uses:` path.
 * @param seen - Action files already read.
 * @returns Each checkout step in it, or in the local actions it calls.
 */
function localCheckouts(root: string, path: string, seen: Set<string>): IStep[] {
  const file = ['action.yml', 'action.yaml'].map((name) => join(root, path, name)).find((candidate) => existsSync(candidate));
  if (file === undefined || seen.has(file)) return [];
  seen.add(file);
  const action = parse(readFileSync(file, 'utf8')) as IAction;
  return checkouts(root, action.runs?.steps ?? [], seen);
}

/**
 * Reports whether a checkout step leaves the job token in `.git/config`.
 * @param step - A checkout step.
 * @returns Whether it lacks `persist-credentials: false`.
 */
function persistsToken(step: IStep): boolean {
  return !(isRecord(step.with) && step.with['persist-credentials'] === false);
}

/**
 * Reports whether a parsed YAML value is a mapping.
 * @param value - Parsed YAML value.
 * @returns Whether it is an object other than an array.
 */
function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
