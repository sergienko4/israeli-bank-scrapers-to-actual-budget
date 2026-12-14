/**
 * E2E tests for --validate CLI flag
 * Verifies config validation report output from Docker
 */

import { describe, it, expect, afterAll } from 'vitest';
import {
  runImporterDocker, writeTempConfig,
  createTempFileTracker, hasDockerImage,
} from './helpers/dockerRunner.js';
import { createBaseConfig } from './helpers/testData.js';
import { TEST_CREDENTIAL } from '../helpers/testCredentials.js';

const temp = createTempFileTracker();

afterAll(() => { temp.cleanup(); });

const VALID_UUID = 'e2e00000-0000-0000-0000-000000000001';

function makeValidateConfig(banks: Record<string, unknown>) {
  return {
    actual: {
      init: { serverURL: 'http://localhost:5006', password: TEST_CREDENTIAL, dataDir: '/app/data' },
      budget: { syncId: '00000000-0000-0000-0000-000000000000', password: null },
    },
    banks,
    notifications: { enabled: false },
  };
}

describe.runIf(hasDockerImage())('--validate flag E2E', () => {
  it('exits 0 and shows [PASS] for all offline checks with valid config', () => {
    const config = makeValidateConfig({
      discount: {
        id: '123', password: TEST_CREDENTIAL, num: 'ABC', daysBack: 7,
        targets: [{ actualAccountId: VALID_UUID, reconcile: false, accounts: 'all' }],
      },
    });
    const configPath = writeTempConfig('validate-valid', config);
    temp.track(configPath);

    const result = runImporterDocker({ configPath, nodeArgs: ['--validate'] });

    expect(result.output).toContain('Config Validation Report');
    expect(result.output).toContain('[PASS]');
    expect(result.output).toContain('Bank "discount" — known institution');
    // Online check for Actual server will fail (no server in E2E), but offline passes
    expect(result.output).not.toContain('[FAIL] Bank');
  });

  it('exits 1 and shows "Did you mean?" for typo bank name', () => {
    const config = makeValidateConfig({
      disount: {
        id: '123', password: TEST_CREDENTIAL, num: 'ABC', daysBack: 7,
        targets: [{ actualAccountId: VALID_UUID, reconcile: false, accounts: 'all' }],
      },
    });
    const configPath = writeTempConfig('validate-typo', config);
    temp.track(configPath);

    const result = runImporterDocker({ configPath, nodeArgs: ['--validate'] });

    expect(result.output).toContain('[FAIL]');
    expect(result.output).toContain('unknown institution');
    expect(result.output).toContain('discount');
    expect(result.exitCode).toBe(1);
  });

  it('exits 1 and reports invalid syncId UUID without showing it', () => {
    const config = makeValidateConfig({
      discount: {
        id: '123', password: TEST_CREDENTIAL, num: 'ABC', daysBack: 7,
        targets: [{ actualAccountId: VALID_UUID, reconcile: false, accounts: 'all' }],
      },
    });
    config.actual.budget.syncId = 'not-a-uuid';
    const configPath = writeTempConfig('validate-bad-uuid', config);
    temp.track(configPath);

    const result = runImporterDocker({ configPath, nodeArgs: ['--validate'] });

    expect(result.output).toContain(
      '[FAIL] Invalid ACTUAL_BUDGET_SYNC_ID format. Expected a UUID like "12345678-1234-1234-1234-123456789abc".',
    );
    expect(result.output).not.toContain('not-a-uuid');
    expect(result.exitCode).toBe(1);
  });

  it('exits 1 and reports a refused messageFormat without showing it', () => {
    const config = {
      ...makeValidateConfig({
        discount: {
          id: '123', password: TEST_CREDENTIAL, num: 'ABC', daysBack: 7,
          targets: [{ actualAccountId: VALID_UUID, reconcile: false, accounts: 'all' }],
        },
      }),
      notifications: {
        enabled: true,
        telegram: { botToken: '123456789:ABCdefGHI', chatId: '-1001234567890', messageFormat: 'bogus-format' },
      },
    };
    const configPath = writeTempConfig('validate-bad-message-format', config);
    temp.track(configPath);

    const result = runImporterDocker({ configPath, nodeArgs: ['--validate'] });

    expect(result.output).toContain(
      '[FAIL] Invalid messageFormat. Must be one of: summary, compact, ledger, emoji',
    );
    expect(result.output).not.toContain('bogus-format');
    expect(result.exitCode).toBe(1);
  });

  it('exits 1 and reports a twoFactorTimeout of 0', () => {
    const config = makeValidateConfig({
      discount: {
        id: '123', password: TEST_CREDENTIAL, num: 'ABC', daysBack: 7, twoFactorTimeout: 0,
        targets: [{ actualAccountId: VALID_UUID, reconcile: false, accounts: 'all' }],
      },
    });
    const configPath = writeTempConfig('validate-bad-2fa-timeout', config);
    temp.track(configPath);

    const result = runImporterDocker({ configPath, nodeArgs: ['--validate'] });

    expect(result.output).toContain(
      '[FAIL] discount: "twoFactorTimeout" must be an integer between 1 and 600. Got: 0',
    );
    expect(result.exitCode).toBe(1);
  });

  it('exits 1 and reports a twoFactorAuth of 1', () => {
    const config = makeValidateConfig({
      discount: {
        id: '123', password: TEST_CREDENTIAL, num: 'ABC', daysBack: 7, twoFactorAuth: 1,
        targets: [{ actualAccountId: VALID_UUID, reconcile: false, accounts: 'all' }],
      },
    });
    const configPath = writeTempConfig('validate-bad-2fa-auth', config);
    temp.track(configPath);

    const result = runImporterDocker({ configPath, nodeArgs: ['--validate'] });

    expect(result.output).toContain(
      '[FAIL] discount: "twoFactorAuth" must be true or false. Got: number',
    );
    expect(result.exitCode).toBe(1);
  });

  it('exits 1 and reports a portal secureCookies of 1', () => {
    const config = {
      ...makeValidateConfig({
        discount: {
          id: '123', password: TEST_CREDENTIAL, num: 'ABC', daysBack: 7,
          targets: [{ actualAccountId: VALID_UUID, reconcile: false, accounts: 'all' }],
        },
      }),
      portal: { enabled: false, secureCookies: 1 },
    };
    const configPath = writeTempConfig('validate-bad-secure-cookies', config);
    temp.track(configPath);

    const result = runImporterDocker({ configPath, nodeArgs: ['--validate'] });

    expect(result.output).toContain(
      '[FAIL] portal: "secureCookies" must be true or false. Got: number',
    );
    expect(result.exitCode).toBe(1);
  });

  it('exits 1 and reports a daysBack of 50', () => {
    const config = makeValidateConfig({
      discount: {
        id: '123', password: TEST_CREDENTIAL, num: 'ABC', daysBack: 50,
        targets: [{ actualAccountId: VALID_UUID, reconcile: false, accounts: 'all' }],
      },
    });
    const configPath = writeTempConfig('validate-bad-days-back', config);
    temp.track(configPath);

    const result = runImporterDocker({ configPath, nodeArgs: ['--validate'] });

    expect(result.output).toContain(
      '[FAIL] discount: "daysBack" must be an integer between 1 and 30. Got: 50',
    );
    expect(result.exitCode).toBe(1);
  });

  it('exits 1 and reports targets that are not a list, without a TypeError', () => {
    const config = makeValidateConfig({
      discount: { id: '123', password: TEST_CREDENTIAL, num: 'ABC', daysBack: 7, targets: {} },
    });
    const configPath = writeTempConfig('validate-targets-object', config);
    temp.track(configPath);

    const result = runImporterDocker({ configPath, nodeArgs: ['--validate'] });

    expect(result.output).toContain(
      '[FAIL] No targets configured for discount. At least one target is required.',
    );
    expect(result.output).not.toContain('TypeError');
    expect(result.exitCode).toBe(1);
  });

  it('exits 1 and reports a serverURL that is not text, without a TypeError', () => {
    const config = makeValidateConfig({
      discount: {
        id: '123', password: TEST_CREDENTIAL, num: 'ABC', daysBack: 7,
        targets: [{ actualAccountId: VALID_UUID, reconcile: false, accounts: 'all' }],
      },
    });
    (config.actual.init as Record<string, unknown>).serverURL = 5;
    const configPath = writeTempConfig('validate-server-url-number', config);
    temp.track(configPath);

    const result = runImporterDocker({ configPath, nodeArgs: ['--validate'] });

    expect(result.output).toContain('[FAIL] actual.init: "serverURL" must be a string. Got: number');
    expect(result.output).not.toContain('TypeError');
    expect(result.exitCode).toBe(1);
  });

  it('exits 1 and reports a reconcile written as text', () => {
    const config = makeValidateConfig({
      discount: {
        id: '123', password: TEST_CREDENTIAL, num: 'ABC', daysBack: 7,
        targets: [{ actualAccountId: VALID_UUID, reconcile: 'yes', accounts: 'all' }],
      },
    });
    const configPath = writeTempConfig('validate-reconcile-text', config);
    temp.track(configPath);

    const result = runImporterDocker({ configPath, nodeArgs: ['--validate'] });

    expect(result.output).toContain(
      '[FAIL] discount target 0: "reconcile" must be true or false. Got: string',
    );
    expect(result.exitCode).toBe(1);
  });

  it('exits 1 and reports a missing login field', () => {
    const config = makeValidateConfig({
      discount: {
        id: '123', password: TEST_CREDENTIAL, daysBack: 7,
        targets: [{ actualAccountId: VALID_UUID, reconcile: false, accounts: 'all' }],
      },
    });
    const configPath = writeTempConfig('validate-missing-num', config);
    temp.track(configPath);

    const result = runImporterDocker({ configPath, nodeArgs: ['--validate'] });

    expect(result.output).toContain('[FAIL] Discount bank requires: id, password, num');
    expect(result.exitCode).toBe(1);
  });

  it('shows a target that leaves reconcile out as reconcile=false', () => {
    const config = makeValidateConfig({
      discount: {
        id: '123', password: TEST_CREDENTIAL, num: 'ABC', daysBack: 7,
        targets: [{ actualAccountId: VALID_UUID, accounts: 'all' }],
      },
    });
    const configPath = writeTempConfig('validate-no-reconcile', config);
    temp.track(configPath);

    const result = runImporterDocker({ configPath, nodeArgs: ['--validate'] });

    expect(result.output).toContain('accounts=all, reconcile=false');
    expect(result.output).not.toContain('[FAIL] discount target');
  });

  it('shows warning when no daysBack/startDate set', () => {
    const config = makeValidateConfig({
      leumi: {
        username: 'user', password: TEST_CREDENTIAL,
        targets: [{ actualAccountId: VALID_UUID, reconcile: false, accounts: 'all' }],
      },
    });
    const configPath = writeTempConfig('validate-warn-dates', config);
    temp.track(configPath);

    const result = runImporterDocker({ configPath, nodeArgs: ['--validate'] });

    expect(result.output).toContain('[WARN]');
    expect(result.output).toContain('~1 year');
  });

  it('does not start full import when --validate is passed', () => {
    const config = createBaseConfig();
    const configPath = writeTempConfig('validate-no-import', config);
    temp.track(configPath);

    const result = runImporterDocker({
      configPath,
      nodeArgs: ['--validate'],
    });

    expect(result.output).toContain('Config Validation Report');
    expect(result.output).not.toContain('Starting Israeli Bank Importer');
    expect(result.output).not.toContain('Processing');
  });
});
