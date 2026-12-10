/**
 * E2E test: an import keeps transaction details out of the container's output.
 *
 * With its default logging, `@actual-app/api` prints every imported
 * transaction (payee text, amount, date, notes and account name) as
 * "Debug data for the operations". The container's output is its log, so the
 * importer turns that logging off on every connection.
 */

import { readFileSync } from 'fs';
import { join } from 'path';

import { afterAll, describe, expect, it } from 'vitest';

import {
  createTempFileTracker, findBudgetId, getFixturesDir, hasDockerImage,
  runImporterDocker, writeTempConfig,
} from './helpers/dockerRunner.js';
import { createBaseConfig } from './helpers/testData.js';

const MOCK_RESULT = join(getFixturesDir(), 'mock-scraper-result.json');
const HAS_BUDGET = !!findBudgetId();
const temp = createTempFileTracker();

/** The part of the mock scraper result this test reads. */
interface IMockScraperResult {
  accounts: { txns: { description: string }[] }[];
}

/**
 * Reads the payee texts of the mock bank's transactions.
 * @returns Every transaction description in the mock scraper result.
 */
function mockDescriptions(): string[] {
  const result = JSON.parse(readFileSync(MOCK_RESULT, 'utf8')) as IMockScraperResult;
  return result.accounts.flatMap((account) => account.txns.map((txn) => txn.description));
}

afterAll(() => { temp.cleanup(); });

describe.runIf(hasDockerImage())('Import log privacy E2E', () => {
  it.runIf(HAS_BUDGET)('imports without printing the imported transactions', () => {
    const configPath = writeTempConfig('log-privacy', createBaseConfig());
    temp.track(configPath);

    const result = runImporterDocker({
      configPath, mockScraperFile: MOCK_RESULT, budgetId: findBudgetId()!,
    });

    expect(result.exitCode).toBe(0);
    expect(result.output).toMatch(/Importing [1-9]\d* transactions/);
    expect(result.output).toContain('Import process completed');
    expect(result.output).not.toContain('Debug data for the operations');
    for (const description of mockDescriptions()) {
      expect(result.output).not.toContain(description);
    }
  });
});
