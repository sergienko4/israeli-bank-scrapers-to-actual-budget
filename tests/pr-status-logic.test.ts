/**
 * Canary tests for scripts/pr-status-logic.cjs — the verdict logic behind the
 * PR Status Watch workflow (.github/workflows/pr-status-watch.yml).
 *
 * These lock the contract that the CI verdict EXCLUDES CodeRabbit's own check
 * run, so a CodeRabbit rate-limit ("Insufficient usage credits", the exact
 * state observed on PR #464) is never reported as a CI failure. The CI verdict
 * also EXCLUDES the watch's own check runs, so its cancelled run (PR #1044) is
 * never reported as a CI failure. They also lock the latest-review resolution
 * and the overall ready/blocked precedence. They fail if either exclusion is
 * removed or the precedence is reordered.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, it, expect } from 'vitest';
import { parse } from 'yaml';
import {
  WATCH_CHECK_NAME,
  isCodeRabbit,
  ciVerdict,
  crVerdict,
  overallVerdict,
} from '../scripts/pr-status-logic.cjs';

const WORKFLOWS = join(fileURLToPath(new URL('../', import.meta.url)), '.github/workflows');

const checkRun = (name: string, conclusion: string | null, status = 'COMPLETED') => ({
  __typename: 'CheckRun' as const,
  name,
  status,
  conclusion,
});

const statusContext = (context: string, state: string) => ({
  __typename: 'StatusContext' as const,
  context,
  state,
});

const review = (login: string, state: string, submittedAt: string) => ({
  author: { login },
  state,
  submittedAt,
});

/**
 * Lists every workflow job whose `name:`, or id when it has none, is `name`.
 * Expressions (`${{ }}`) are compared as written, not evaluated.
 * @param name - The check-run name to look for.
 * @returns Each matching job as `file:job`.
 */
const jobsNamed = (name: string): string[] =>
  readdirSync(WORKFLOWS)
    .filter((file) => /\.ya?ml$/.test(file))
    .flatMap((file) => {
      const doc = parse(readFileSync(join(WORKFLOWS, file), 'utf8')) as {
        jobs?: Record<string, { name?: string }>;
      };
      return Object.entries(doc.jobs ?? {})
        .filter(([id, job]) => (job.name ?? id) === name)
        .map(([id]) => `${file}:${id}`);
    });

describe('isCodeRabbit', () => {
  it('matches CodeRabbit check names and bot logins case-insensitively', () => {
    expect(isCodeRabbit('CodeRabbit')).toBe(true);
    expect(isCodeRabbit('coderabbitai')).toBe(true);
    expect(isCodeRabbit('coderabbitai[bot]')).toBe(true);
    expect(isCodeRabbit('CODERABBIT')).toBe(true);
  });

  it('does not match real CI checks or other authors', () => {
    expect(isCodeRabbit('Test & Lint')).toBe(false);
    expect(isCodeRabbit('Build & Audit')).toBe(false);
    expect(isCodeRabbit('some-other-bot')).toBe(false);
    expect(isCodeRabbit('')).toBe(false);
    expect(isCodeRabbit(null)).toBe(false);
    expect(isCodeRabbit(undefined)).toBe(false);
  });
});

describe('ciVerdict — excludes CodeRabbit so its outage is not CI red', () => {
  it('returns SUCCESS when all real CI passes even if the CodeRabbit check failed', () => {
    const contexts = [
      checkRun('Test & Lint', 'SUCCESS'),
      checkRun('Build & Audit', 'SUCCESS'),
      checkRun('CodeRabbit', 'FAILURE'), // "Insufficient usage credits"
    ];
    expect(ciVerdict(contexts)).toBe('SUCCESS');
  });

  it('reproduces PR #464: real checks mostly green with two pending => PENDING (CodeRabbit ignored)', () => {
    const contexts = [
      checkRun('Test & Lint', 'SUCCESS'),
      checkRun('Build & Audit', 'SUCCESS'),
      checkRun('SonarCloud Analysis', 'SUCCESS'),
      checkRun('CodeQL Security Scan', 'SUCCESS'),
      checkRun('Documentation Quality', 'SUCCESS'),
      checkRun('License Compliance', 'SUCCESS'),
      checkRun('E2E Tests', null, 'IN_PROGRESS'),
      checkRun('Container Security Scan', null, 'QUEUED'),
      checkRun('CodeRabbit', 'FAILURE'),
    ];
    expect(ciVerdict(contexts)).toBe('PENDING');
  });

  it('returns FAILURE on a real CI failure regardless of CodeRabbit', () => {
    const contexts = [checkRun('Test & Lint', 'FAILURE'), checkRun('CodeRabbit', 'SUCCESS')];
    expect(ciVerdict(contexts)).toBe('FAILURE');
  });

  it('treats NEUTRAL and SKIPPED conclusions as non-failing', () => {
    const contexts = [checkRun('A', 'NEUTRAL'), checkRun('B', 'SKIPPED'), checkRun('C', 'SUCCESS')];
    expect(ciVerdict(contexts)).toBe('SUCCESS');
  });

  it('honours legacy StatusContext states', () => {
    expect(ciVerdict([statusContext('legacy', 'PENDING')])).toBe('PENDING');
    expect(ciVerdict([statusContext('legacy', 'FAILURE')])).toBe('FAILURE');
    expect(ciVerdict([statusContext('legacy', 'SUCCESS')])).toBe('SUCCESS');
  });

  it('returns NONE when there are no checks, or only CodeRabbit', () => {
    expect(ciVerdict([])).toBe('NONE');
    expect(ciVerdict([checkRun('CodeRabbit', 'FAILURE')])).toBe('NONE');
    expect(ciVerdict(undefined as unknown as [])).toBe('NONE');
  });
});

describe("ciVerdict — excludes the watch's own runs", () => {
  const greenCi = [
    'Build & Audit',
    'Documentation Quality',
    'CodeQL Security Scan',
    'Container Security Scan',
    'License Compliance',
    'Semgrep Security Scan',
    'Test & Lint',
    'E2E Tests / E2E Tests',
    'SonarCloud Analysis',
    'CI Pass',
    'CodeQL',
    'Trivy',
    'SonarCloud Code Analysis',
  ].map((name) => checkRun(name, 'SUCCESS'));

  it('reproduces PR #1044: watch runs cancelled by its concurrency group are not CI red', () => {
    const contexts = [
      checkRun(WATCH_CHECK_NAME, 'CANCELLED'),
      checkRun(WATCH_CHECK_NAME, 'CANCELLED'),
      checkRun(WATCH_CHECK_NAME, 'SUCCESS'),
      ...greenCi,
      checkRun('CodeRabbit', 'SUCCESS'),
    ];
    expect(ciVerdict(contexts)).toBe('SUCCESS');
  });

  it('does not wait on the run that is reading the rollup', () => {
    const contexts = [...greenCi, checkRun(WATCH_CHECK_NAME, null, 'IN_PROGRESS')];
    expect(ciVerdict(contexts)).toBe('SUCCESS');
  });

  it('returns NONE when only the watch and CodeRabbit have runs', () => {
    const contexts = [checkRun(WATCH_CHECK_NAME, 'CANCELLED'), checkRun('CodeRabbit', 'SKIPPED')];
    expect(ciVerdict(contexts)).toBe('NONE');
  });

  it('still reports a cancelled real CI check as FAILURE', () => {
    const contexts = [
      checkRun('Test & Lint', 'CANCELLED'),
      checkRun('Build & Audit', 'SUCCESS'),
      checkRun(WATCH_CHECK_NAME, 'SUCCESS'),
    ];
    expect(ciVerdict(contexts)).toBe('FAILURE');
  });

  it('counts a commit status of the same name, as an Actions job reports a check run', () => {
    expect(ciVerdict([statusContext(WATCH_CHECK_NAME, 'FAILURE')])).toBe('FAILURE');
  });

  it('names only the reflect job of pr-status-watch.yml, so no CI job is hidden', () => {
    expect(jobsNamed(WATCH_CHECK_NAME)).toEqual(['pr-status-watch.yml:reflect']);
  });

  it('keeps the reflect job free of a matrix and `uses:`, which rename its check run', () => {
    const { jobs } = parse(readFileSync(join(WORKFLOWS, 'pr-status-watch.yml'), 'utf8')) as {
      jobs: Record<string, object>;
    };
    expect(jobs.reflect).not.toHaveProperty('strategy.matrix');
    expect(jobs.reflect).not.toHaveProperty('uses');
  });
});

describe('crVerdict — latest CodeRabbit review wins', () => {
  it('returns NONE when CodeRabbit has not reviewed (human reviews ignored)', () => {
    expect(crVerdict([review('a-human', 'COMMENTED', '2026-06-16T10:00:00Z')])).toBe('NONE');
    expect(crVerdict([])).toBe('NONE');
    expect(crVerdict(undefined as unknown as [])).toBe('NONE');
  });

  it('picks the most recent CodeRabbit review by submittedAt', () => {
    const reviews = [
      review('coderabbitai[bot]', 'CHANGES_REQUESTED', '2026-06-16T10:00:00Z'),
      review('coderabbitai[bot]', 'APPROVED', '2026-06-16T12:00:00Z'),
    ];
    expect(crVerdict(reviews)).toBe('APPROVED');
    expect(crVerdict([...reviews].reverse())).toBe('APPROVED');
  });

  it('ignores non-CodeRabbit reviews when resolving the latest', () => {
    const reviews = [
      review('coderabbitai[bot]', 'COMMENTED', '2026-06-16T09:00:00Z'),
      review('a-human', 'APPROVED', '2026-06-16T23:00:00Z'),
    ];
    expect(crVerdict(reviews)).toBe('COMMENTED');
  });

  it('is robust when a CodeRabbit review has no submittedAt (sorts it oldest)', () => {
    const reviews = [
      review('coderabbitai[bot]', 'CHANGES_REQUESTED', '2026-06-16T10:00:00Z'),
      { author: { login: 'coderabbitai[bot]' }, state: 'COMMENTED', submittedAt: undefined },
    ];
    expect(crVerdict(reviews)).toBe('CHANGES_REQUESTED');
  });
});

describe('overallVerdict — precedence', () => {
  it('CI failure blocks regardless of CodeRabbit', () => {
    expect(overallVerdict('FAILURE', 'NONE')).toContain('CI failing');
    expect(overallVerdict('FAILURE', 'CHANGES_REQUESTED')).toContain('CI failing');
  });

  it('CodeRabbit changes-requested blocks even while CI is still running', () => {
    expect(overallVerdict('SUCCESS', 'CHANGES_REQUESTED')).toContain('requested changes');
    expect(overallVerdict('PENDING', 'CHANGES_REQUESTED')).toContain('requested changes');
  });

  it('waits on CI while checks run or before any check exists', () => {
    expect(overallVerdict('PENDING', 'NONE')).toContain('CI running');
    expect(overallVerdict('NONE', 'APPROVED')).toContain('CI running');
  });

  it('waits on CodeRabbit once CI is green but no review yet', () => {
    expect(overallVerdict('SUCCESS', 'NONE')).toContain('review pending');
  });

  it('is ready when CI is green and CodeRabbit has reviewed', () => {
    expect(overallVerdict('SUCCESS', 'APPROVED')).toContain('Ready for maintainer');
    expect(overallVerdict('SUCCESS', 'COMMENTED')).toContain('Ready for maintainer');
  });
});
