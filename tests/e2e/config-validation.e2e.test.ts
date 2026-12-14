/**
 * Config Validation E2E Tests
 *
 * Cross-cutting cases (invalid syncId, conflicting dates) stay one-off
 * because they aren't bank-specific. All bank-specific scenarios are
 * driven from CREDENTIAL_SPECS via `describe.each` so every spec'd bank
 * exercises the same Docker pipeline — adding a new bank with a spec
 * automatically extends E2E coverage.
 */

import { describe, it, expect, afterAll } from 'vitest';
import { join } from 'path';
import { runImporterDocker, getFixturesDir, writeTempConfig, createTempFileTracker, hasDockerImage, findBudgetId } from './helpers/dockerRunner.js';
import { createBaseConfig } from './helpers/testData.js';
import {
  fakeValidBankConfigFor,
  fakeBankConfigMissingField,
  BANK_SPEC_CASES,
} from '../helpers/factories.js';
import { fakePortalConfig } from '../helpers/portalFactories.js';
import { TEST_CREDENTIAL } from '../helpers/testCredentials.js';

const FIXTURES = getFixturesDir();
const E2E_TARGET = { actualAccountId: 'e2e00000-0000-0000-0000-000000000001', reconcile: false, accounts: 'all' as const };
const E2E_BUDGET = 'e2e-test-budget-dummy';
const FOREIGN_PHONE = '+447700900123';
const HAS_BUDGET = !!findBudgetId();
const temp = createTempFileTracker();

afterAll(() => { temp.cleanup(); });

describe.runIf(hasDockerImage())('Config Validation E2E', () => {
  describe('happy path — cross-cutting', () => {
    it('default e2eTestBank config loads without ConfigurationError', () => {
      const configPath = writeTempConfig('valid', createBaseConfig());
      temp.track(configPath);

      const result = runImporterDocker({
        configPath,
        mockScraperFile: join(FIXTURES, 'mock-scraper-result.json'),
        budgetId: E2E_BUDGET,
        env: { E2E_LOCAL_BUDGET_ID: E2E_BUDGET },
      });

      // Config validation is fully exercised by the "Starting" banner +
      // absence of ConfigurationError. The downstream import legitimately
      // exits non-zero in CI (no real Actual Budget reachable), so the
      // exit code is intentionally not asserted here.
      expect(result.output).not.toContain('ConfigurationError');
      expect(result.output).toContain('Starting Israeli Bank Importer');
    });

    it('starts with a target that leaves reconcile out', () => {
      const config = createBaseConfig();
      (config.banks.e2eTestBank as Record<string, unknown>).targets = [
        { actualAccountId: E2E_TARGET.actualAccountId, accounts: 'all' },
      ];
      const configPath = writeTempConfig('no-reconcile', config);
      temp.track(configPath);

      const result = runImporterDocker({
        configPath,
        mockScraperFile: join(FIXTURES, 'mock-scraper-result.json'),
        budgetId: E2E_BUDGET,
        env: { E2E_LOCAL_BUDGET_ID: E2E_BUDGET },
      });

      expect(result.output).not.toContain('ConfigurationError');
      expect(result.output).toContain('Starting Israeli Bank Importer');
    });

    it.runIf(HAS_BUDGET)('imports with ACTUAL_DATA_DIR when dataDir points outside it, without logging the path', () => {
      const budgetId = findBudgetId()!;
      const outsideDataDir = '/tmp/outside-data';
      const config = createBaseConfig();
      config.actual.init.dataDir = outsideDataDir;
      const configPath = writeTempConfig('outside-data-dir', config);
      temp.track(configPath);

      const result = runImporterDocker({
        configPath,
        mockScraperFile: join(FIXTURES, 'mock-scraper-result.json'),
        budgetId,
        env: { E2E_LOCAL_BUDGET_ID: budgetId },
      });

      expect(result.output).toContain('actual.init.dataDir is outside ACTUAL_DATA_DIR; using ACTUAL_DATA_DIR instead');
      expect(result.output).toContain('Import process completed');
      expect(result.output).not.toContain(outsideDataDir);
    });
  });

  describe('error handling — cross-cutting', () => {
    it('rejects invalid syncId — exits 1 with UUID format error, without showing it', () => {
      const config = createBaseConfig();
      config.actual.budget.syncId = 'not-a-uuid';
      const configPath = writeTempConfig('bad-uuid', config);
      temp.track(configPath);

      const result = runImporterDocker({ configPath });

      expect(result.exitCode).toBeGreaterThan(0);
      expect(result.output).toContain(
        'Invalid ACTUAL_BUDGET_SYNC_ID format. Expected a UUID like "12345678-1234-1234-1234-123456789abc".',
      );
      expect(result.output).not.toContain('not-a-uuid');
    });

    it('rejects a config with no actual block — exits 1 with the reason and no stack trace', () => {
      const config: Record<string, unknown> = createBaseConfig();
      delete config.actual;
      const configPath = writeTempConfig('no-actual', config);
      temp.track(configPath);

      const result = runImporterDocker({ configPath });

      expect(result.exitCode).toBe(1);
      expect(result.output).toContain('Fatal: "actual" must be an object. Got: missing');
      expect(result.output).not.toContain('TypeError');
      expect(result.output).not.toMatch(/^\s+at /m);
    });

    it('rejects a config.json that is a list even with credentials.json beside it — exits 1 naming the file', () => {
      const configPath = writeTempConfig('list-root', []);
      const credentialsPath = writeTempConfig('list-root-credentials', { actual: { init: { password: TEST_CREDENTIAL } } });
      temp.track(configPath);
      temp.track(credentialsPath);

      const result = runImporterDocker({ configPath, volumes: [`${credentialsPath}:/app/credentials.json:ro`] });

      expect(result.exitCode).toBe(1);
      expect(result.output).toContain('Fatal: /app/config.json must be a JSON object. Got: array');
      expect(result.output).not.toContain('TypeError');
      expect(result.output).not.toMatch(/^\s+at /m);
    });

    it('rejects conflicting date config — exits 1 with "cannot use both"', () => {
      const config = createBaseConfig();
      (config.banks.e2eTestBank as Record<string, unknown>).startDate = '2026-01-01';
      const configPath = writeTempConfig('both-dates', config);
      temp.track(configPath);

      const result = runImporterDocker({ configPath });

      expect(result.exitCode).toBeGreaterThan(0);
      expect(result.output).toContain('cannot use both');
      expect(result.output).toContain('startDate');
      expect(result.output).toContain('daysBack');
    });

    it('rejects a blank account number in a target — exits before startup', () => {
      const config = createBaseConfig();
      (config.banks.e2eTestBank as Record<string, unknown>).targets = [
        { ...E2E_TARGET, accounts: ['1234', ''] },
      ];
      const configPath = writeTempConfig('blank-account', config);
      temp.track(configPath);

      const result = runImporterDocker({ configPath });

      expect(result.exitCode).toBeGreaterThan(0);
      expect(result.output).toContain(
        'Invalid accounts for e2eTestBank target 0. Must be "all" or a list of account numbers.',
      );
      expect(result.output).not.toContain('Starting Israeli Bank Importer');
    });

    it(
      'rejects a foreign phone before startup without exposing it',
      /**
       * Verifies Docker config validation rejects foreign phone credentials safely.
       * @returns Nothing.
       */
      () => {
        const config = createBaseConfig({
          banks: {
            paybox: fakeValidBankConfigFor('paybox', {
              phoneNumber: FOREIGN_PHONE,
              targets: [E2E_TARGET],
            }),
          },
        });
        const configPath = writeTempConfig('foreign-phone', config);
        temp.track(configPath);

        const result = runImporterDocker({ configPath });

        expect(result.exitCode).toBeGreaterThan(0);
        expect(result.output).toContain('Invalid phone number format');
        expect(result.output).not.toContain(FOREIGN_PHONE);
        expect(result.output).not.toContain('Starting Israeli Bank Importer');
      },
    );

    it(
      'rejects a Telegram allowedUserIds entry that is not a user id, without exposing it',
      /**
       * Verifies Docker config validation rejects a malformed Telegram allowlist.
       * @returns Nothing.
       */
      () => {
        const config = createBaseConfig({
          notifications: {
            enabled: true,
            telegram: {
              botToken: '123456789:ABCdefGHI', chatId: '-1001234567890',
              allowedUserIds: ['@family_member_handle'],
            },
          },
        });
        const configPath = writeTempConfig('bad-telegram-allowlist', config);
        temp.track(configPath);

        const result = runImporterDocker({ configPath });

        expect(result.exitCode).toBeGreaterThan(0);
        expect(result.output).toContain('allowedUserIds entry 1 is not a numeric user id');
        expect(result.output).not.toContain('family_member_handle');
      },
    );

    it(
      'rejects a twoFactorTimeout written as text before startup, without exposing it',
      /**
       * Verifies Docker config validation refuses a non-numeric 2FA timeout.
       * @returns Nothing.
       */
      () => {
        const config = createBaseConfig();
        (config.banks.e2eTestBank as Record<string, unknown>).twoFactorTimeout = '5 minutes';
        const configPath = writeTempConfig('bad-two-factor-timeout', config);
        temp.track(configPath);

        const result = runImporterDocker({ configPath });

        expect(result.exitCode).toBeGreaterThan(0);
        expect(result.output).toContain(
          'e2eTestBank: "twoFactorTimeout" must be an integer between 1 and 600. Got: string',
        );
        expect(result.output).not.toContain('5 minutes');
        expect(result.output).not.toContain('Starting Israeli Bank Importer');
      },
    );

    it(
      'rejects a twoFactorAuth written as text before startup',
      /**
       * Verifies Docker config validation refuses a quoted 2FA switch, which
       * used to turn 2FA on.
       * @returns Nothing.
       */
      () => {
        const config = createBaseConfig();
        (config.banks.e2eTestBank as Record<string, unknown>).twoFactorAuth = 'false';
        const configPath = writeTempConfig('bad-two-factor-auth', config);
        temp.track(configPath);

        const result = runImporterDocker({ configPath });

        expect(result.exitCode).toBeGreaterThan(0);
        expect(result.output).toContain(
          'e2eTestBank: "twoFactorAuth" must be true or false. Got: string',
        );
        expect(result.output).not.toContain('Starting Israeli Bank Importer');
      },
    );

    it(
      'rejects a listenForCommands written as text before startup',
      /**
       * Verifies Docker config validation refuses a quoted command switch,
       * which used to start the bot.
       * @returns Nothing.
       */
      () => {
        const config = createBaseConfig({
          notifications: {
            enabled: true,
            telegram: { botToken: '123456789:ABCdefGHI', chatId: '111111', listenForCommands: 'false' },
          },
        });
        const configPath = writeTempConfig('bad-listen-for-commands', config);
        temp.track(configPath);

        const result = runImporterDocker({ configPath });

        expect(result.exitCode).toBeGreaterThan(0);
        expect(result.output).toContain(
          'notifications.telegram: "listenForCommands" must be true or false. Got: string',
        );
        expect(result.output).not.toContain('Starting Israeli Bank Importer');
      },
    );

    it(
      'keeps the portal from starting when secureCookies is written as text',
      /**
       * Verifies the portal refuses a quoted cookie switch, which used to
       * serve session cookies without the Secure flag.
       * @returns Nothing.
       */
      () => {
        const config = createBaseConfig({ portal: { ...fakePortalConfig(), secureCookies: 'true' } });
        const configPath = writeTempConfig('bad-secure-cookies', config);
        temp.track(configPath);

        const result = runImporterDocker({ configPath, entry: 'dist/Portal.js' });

        expect(result.output).toContain(
          'Portal: cannot start: portal: "secureCookies" must be true or false. Got: string',
        );
        expect(result.output).not.toContain('Config portal on');
      },
    );
  });

  // Spec-driven cross-bank E2E. Each iteration runs two real Docker
  // invocations (happy + failure) so every bank's full pipeline is exercised.
  describe.each(BANK_SPEC_CASES)('bank pipeline E2E — $bankId', ({ bankId, spec }) => {
    it(`accepts a valid ${bankId} config end-to-end`, () => {
      const config = createBaseConfig({
        banks: {
          [bankId]: { ...fakeValidBankConfigFor(bankId, { targets: [E2E_TARGET] }) },
        },
      });
      const configPath = writeTempConfig(`valid-${bankId}`, config);
      temp.track(configPath);

      const result = runImporterDocker({
        configPath,
        mockScraperFile: join(FIXTURES, 'mock-scraper-result.json'),
        budgetId: E2E_BUDGET,
        env: { E2E_LOCAL_BUDGET_ID: E2E_BUDGET },
      });

      // See note above: downstream import fails in CI without a real
      // Actual Budget server, so we deliberately do not assert on exitCode.
      expect(result.output).not.toContain('ConfigurationError');
      expect(result.output).toContain('Starting Israeli Bank Importer');
    });

    it(`rejects ${bankId} when required field "${String(spec.required[0])}" is missing`, () => {
      const missingField = spec.required[0];
      const config = createBaseConfig({
        banks: {
          [bankId]: {
            ...fakeBankConfigMissingField(bankId, missingField),
            targets: [E2E_TARGET],
          },
        },
      });
      const configPath = writeTempConfig(`no-creds-${bankId}`, config);
      temp.track(configPath);

      const result = runImporterDocker({ configPath });

      expect(result.exitCode).toBeGreaterThan(0);
      expect(result.output).toContain('requires');
      expect(result.output).toContain(spec.displayName);
      expect(result.output).toContain(String(missingField));
    });
  });
});
