/**
 * E2E: the budget check of --validate and /check_config against a real Actual
 * server. The check must reach the routes the server serves for each server
 * URL form, tell a budget the server holds from one it does not, and fail for
 * a URL the import cannot use.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { runConfigValidation } from '../../src/Scheduler/Telegram/ConfigHelpers.js';
import { TEST_CREDENTIAL } from '../helpers/testCredentials.js';
import {
  ACTUAL_SERVER_HOST, ACTUAL_SERVER_SETUP_MS, type IActualServer, seedBudget, startActualServer,
  stopActualServer, waitForActualServer,
} from './helpers/actualServerRunner.js';
import {
  createTempFileTracker, type DockerRunResult, hasDockerImage, runImporterDocker, writeTempConfig,
} from './helpers/dockerRunner.js';

const TARGET_ACCOUNT_ID = 'e2e00000-0000-0000-0000-000000000001';
const UNKNOWN_SYNC_ID = 'e2e00000-0000-0000-0000-0000000000ff';
const NETWORK_URL = `http://${ACTUAL_SERVER_HOST}:5006`;

// A trailing slash must reach the same routes, as it does for imports.
const URL_FORMS = [
  { form: 'the server URL', suffix: '' },
  { form: 'the server URL with a trailing slash', suffix: '/' },
];

/**
 * Builds a config that passes every offline check, so the online checks run.
 * @param serverURL - The Actual server URL.
 * @param syncId - The budget sync ID to look up.
 * @returns The config object.
 */
function onlineConfig(serverURL: string, syncId: string): object {
  return {
    actual: {
      init: { serverURL, password: TEST_CREDENTIAL, dataDir: '/app/data' },
      budget: { syncId, password: null },
    },
    banks: {
      discount: {
        id: '123', password: TEST_CREDENTIAL, num: 'ABC', daysBack: 7,
        targets: [{ actualAccountId: TARGET_ACCOUNT_ID, reconcile: false, accounts: 'all' }],
      },
    },
    notifications: { enabled: false },
  };
}

describe.runIf(hasDockerImage())('budget check against a real Actual server', () => {
  const temp = createTempFileTracker();
  let server: IActualServer | undefined;
  let syncId = '';

  // The handle is kept before the first wait, so afterAll removes the server even
  // when the wait or the seeding fails.
  beforeAll(async () => {
    server = startActualServer();
    await waitForActualServer(server);
    syncId = await seedBudget(server, TEST_CREDENTIAL);
  }, ACTUAL_SERVER_SETUP_MS);

  afterAll(() => {
    if (server !== undefined) stopActualServer(server);
    temp.cleanup();
  });

  /**
   * Runs --validate in the importer image, on the server's network.
   * @param serverURL - The server URL the config names.
   * @param budgetSyncId - The budget sync ID the config names.
   * @returns The container's exit code and output.
   */
  function runValidate(serverURL: string, budgetSyncId: string): DockerRunResult {
    const configPath = writeTempConfig('validate-online', onlineConfig(serverURL, budgetSyncId));
    temp.track(configPath);
    return runImporterDocker({ configPath, network: server?.network, nodeArgs: ['--validate'] });
  }

  it.each(URL_FORMS)('--validate exits 0 when $form names a server holding the budget', ({ suffix }) => {
    const result = runValidate(`${NETWORK_URL}${suffix}`, syncId);

    expect(result.output).toContain(`[PASS] Budget ${syncId.slice(0, 8)}… found on server`);
    expect(result.output).toContain('All checks passed ✓');
    expect(result.exitCode).toBe(0);
  });

  it('--validate exits 1 when the server does not hold the budget', () => {
    const result = runValidate(NETWORK_URL, UNKNOWN_SYNC_ID);

    expect(result.output).toContain(
      `[FAIL] Budget "${UNKNOWN_SYNC_ID}" not found — check syncId in Settings → Advanced`,
    );
    expect(result.exitCode).toBe(1);
  });

  describe('/check_config', () => {
    const originalConfigPath = process.env.CONFIG_PATH;
    let configDir: string;

    beforeEach(() => {
      configDir = mkdtempSync(join(tmpdir(), 'check-config-online-'));
      process.env.CONFIG_PATH = join(configDir, 'config.json');
    });

    afterEach(() => {
      if (originalConfigPath === undefined) delete process.env.CONFIG_PATH;
      else process.env.CONFIG_PATH = originalConfigPath;
      rmSync(configDir, { recursive: true, force: true });
    });

    /**
     * Writes the config /check_config loads, naming the server's published URL.
     * @param suffix - Text appended to the server URL.
     * @param budgetSyncId - The budget sync ID the config names.
     */
    function writeConfig(suffix: string, budgetSyncId: string): void {
      const serverURL = `${server?.hostUrl ?? ''}${suffix}`;
      writeFileSync(join(configDir, 'config.json'), JSON.stringify(onlineConfig(serverURL, budgetSyncId)));
    }

    it.each(URL_FORMS)('reports the budget found at $form', async ({ suffix }) => {
      writeConfig(suffix, syncId);

      const report = await runConfigValidation();

      expect(report).toContain(`[PASS] Budget ${syncId.slice(0, 8)}… found on server`);
      expect(report).not.toContain('[FAIL]');
    });

    it('reports a budget the server does not hold as not found', async () => {
      writeConfig('', UNKNOWN_SYNC_ID);

      const report = await runConfigValidation();

      expect(report).toContain(`[FAIL] Budget "${UNKNOWN_SYNC_ID}" not found`);
    });

    // The import cannot log in through such a URL either: @actual-app/api
    // appends `/login` after the query, so it posts to `/account`.
    it('fails at login, as the import does, when the server URL has a query', async () => {
      writeConfig('/?x=1', syncId);

      const report = await runConfigValidation();

      expect(report).toContain('[FAIL] Cannot verify budget: login failed (HTTP 404)');
    });
  });
});
