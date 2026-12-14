import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConfigLoader } from '../../src/Config/ConfigLoader.js';
import { ConfigValidator } from '../../src/Config/ConfigValidator.js';
import type { IValidationResult } from '../../src/Config/ConfigValidator.js';
import { maskSecrets } from '../../src/Portal/ConfigMutations.js';
import bootPortal from '../../src/Portal/PortalBootstrap.js';
import PortalConfigStore from '../../src/Portal/PortalConfigStore.js';
import { hashPassword } from '../../src/Portal/PortalPassword.js';
import type { IBankTarget, IImporterConfig } from '../../src/Types/Index.js';
import { seedConfigDir } from '../helpers/portalFactories.js';
import { TEST_CREDENTIAL } from '../helpers/testCredentials.js';

// The real boot path runs up to `startPortal`; the server itself never starts.
const { startPortal, mockLogger } = vi.hoisted(() => ({
  startPortal: vi.fn(),
  mockLogger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../src/Portal/PortalServer.js', () => ({ startPortal }));
vi.mock('../../src/Logger/Index.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/Logger/Index.js')>(),
  getLogger: () => mockLogger,
}));
// Read the candidate file plainly. The descriptor-safe reader zero-fills an
// 8 MiB buffer on every read, which would dominate this sweep; its own tests
// cover it, and what it returns does not depend on the config's content.
vi.mock('../../src/Config/Loaders/ConfigFileText.js', async () => ({
  default: (await import('../helpers/configTextFromFsMock.js')).default,
}));

type PathKey = string | number;

/** One place in the config: the keys leading to a value, and its own key. */
interface IConfigPath {
  readonly parent: readonly PathKey[];
  readonly key: PathKey;
}

/** One config entry point, given its own copy of the candidate config. */
type Gate = (config: IImporterConfig) => unknown;

/** Marks "remove the key" among the values tried at a path. */
const REMOVED = Symbol('removed');

/**
 * The text of a JavaScript runtime error, which a gate must never pass on in
 * place of a refusal. The last two are the wrappers Save and boot put around
 * anything they catch.
 */
const RUNTIME_ERROR =
  /TypeError|RangeError|Cannot read prop|is not a function|is not iterable|Cannot convert|Invalid config:|Portal failed to start:/;

const TEN_DAYS_MS = 10 * 24 * 60 * 60 * 1000;
const TEN_DAYS_AGO = new Date(Date.now() - TEN_DAYS_MS).toISOString().slice(0, 10);

/**
 * Builds a UUID whose last two digits are `n`, so each id in the baseline differs.
 * @param n - Number from 0 to 99.
 * @returns A valid UUID.
 */
function uuid(n: number): string {
  const suffix = String(n).padStart(2, '0');
  return `0f0e0d0c-0b0a-4908-8706-0504030201${suffix}`;
}

/**
 * Builds a target that carries an account name.
 * @param n - Number that makes its account id unique.
 * @returns A valid target.
 */
function namedTarget(n: number): IBankTarget {
  return { actualAccountId: uuid(n), accountName: 'Main', reconcile: false, accounts: 'all' };
}

/**
 * A config that every gate accepts, with every section and at least one bank
 * for each credential field. The hapoalim target has no account name, so
 * `--validate` summarises it by its account id.
 */
const BASELINE: IImporterConfig = {
  actual: {
    init: { serverURL: 'http://localhost:5006', password: TEST_CREDENTIAL, dataDir: './data' },
    budget: { syncId: uuid(1), password: TEST_CREDENTIAL },
  },
  delayBetweenBanks: 5000,
  banks: {
    discount: {
      id: '123456782', password: TEST_CREDENTIAL, num: 'ABC123', twoFactorAuth: false, daysBack: 7,
      targets: [namedTarget(2)],
    },
    hapoalim: {
      userCode: 'AB12345', password: TEST_CREDENTIAL, daysBack: 7,
      targets: [{ actualAccountId: uuid(3), reconcile: true, accounts: ['1234'] }],
    },
    yahav: {
      username: 'user', nationalID: '123456782', password: TEST_CREDENTIAL, daysBack: 7,
      targets: [namedTarget(4)],
    },
    oneZero: {
      email: 'user@example.com', password: TEST_CREDENTIAL, phoneNumber: '972501234567',
      twoFactorAuth: true, twoFactorTimeout: 300, otpLongTermToken: TEST_CREDENTIAL, daysBack: 14,
      targets: [namedTarget(5)],
    },
    amex: {
      id: '123456782', card6Digits: '123456', password: TEST_CREDENTIAL, daysBack: 30,
      targets: [namedTarget(6)],
    },
    paybox: {
      phoneNumber: '972501234567', twoFactorAuth: true, twoFactorTimeout: 300, daysBack: 14,
      targets: [namedTarget(7)],
    },
    max: {
      username: 'user', password: TEST_CREDENTIAL, id: '123456782', startDate: TEN_DAYS_AGO,
      targets: [namedTarget(8)],
    },
  },
  logConfig: { format: 'words', level: 'info', logDir: './logs' },
  categorization: { mode: 'translate', translations: [{ fromPayee: 'a', toPayee: 'b' }] },
  spendingWatch: [{ alertFromAmount: 1000, numOfDayToCount: 1, watchPayees: ['Netflix'] }],
  notifications: {
    enabled: true,
    maxTransactions: 5,
    telegram: {
      botToken: '123456789:ABCDefGHijKlMnOpQrStUvWxYz', chatId: '-1001234567890',
      allowedUserIds: [123], messageFormat: 'compact', showTransactions: 'new',
      listenForCommands: true, enableReceiptImport: false,
    },
    webhook: { url: 'https://hooks.example.com/importer', format: 'slack' },
  },
  portal: {
    enabled: true, host: '127.0.0.1', port: 8080, authMode: 'both', secureCookies: false,
    sessionSecret: 's'.repeat(48), passwordHash: hashPassword(TEST_CREDENTIAL),
    google: {
      clientId: 'client-id', clientSecret: TEST_CREDENTIAL,
      redirectUri: 'http://localhost:8080/auth/google/callback', allowedEmails: ['user@example.com'],
    },
    app: { enabled: true, redirectUris: ['bankimporter://auth'], accessTokenTtlMinutes: 15, refreshTokenTtlDays: 60 },
  },
};

const storeSeed = seedConfigDir(BASELINE);
const store = new PortalConfigStore(storeSeed.path);
const candidateDir = mkdtempSync(join(tmpdir(), 'config-gates-'));
const candidatePath = join(candidateDir, 'config.json');

/**
 * Runs `--validate`'s offline checks and formats their report, as
 * `--validate` and `/check_config` do.
 * @param config - Candidate config.
 * @returns The printed report.
 */
function checkConfigReport(config: IImporterConfig): string {
  const results = ConfigValidator.validateOffline(config);
  return ConfigValidator.formatReport(results);
}

/**
 * Boots the portal from the candidate file, up to the server start.
 * @returns Every error the boot logged.
 */
async function portalBootErrors(): Promise<unknown[][]> {
  mockLogger.error.mockClear();
  await bootPortal();
  return mockLogger.error.mock.calls;
}

/** Every entry point that reads a config before the importer trusts it. */
const GATES: Readonly<Record<string, Gate>> = {
  'startup': () => new ConfigLoader(candidatePath).load(),
  '--validate and /check_config': checkConfigReport,
  'portal Validate': config => store.validate(config),
  'portal Save': config => store.prepare(config),
  'portal boot': portalBootErrors,
  'portal config read': config => maskSecrets(config),
};

/**
 * Lists the keys under a value: array indexes, or object keys.
 * @param node - Any config value.
 * @returns Its child keys; none for a scalar.
 */
function childKeys(node: unknown): PathKey[] {
  if (Array.isArray(node)) return [...node.keys()];
  if (typeof node === 'object' && node !== null) return Object.keys(node);
  return [];
}

/**
 * Walks every path under a value, depth first.
 * @param node - The value to walk.
 * @param prefix - Keys leading to `node`.
 * @yields Each path under `node`.
 */
function* pathsUnder(node: unknown, prefix: readonly PathKey[]): Generator<IConfigPath> {
  for (const key of childKeys(node)) {
    yield { parent: prefix, key };
    const child: unknown = Reflect.get(node as object, key);
    yield* pathsUnder(child, [...prefix, key]);
  }
}

/**
 * Walks a top-level section of the baseline, the section key included.
 * @param section - Top-level key.
 * @yields The section's own path, then every path under it.
 */
function* sectionPaths(section: string): Generator<IConfigPath> {
  yield { parent: [], key: section };
  const value: unknown = Reflect.get(BASELINE, section);
  yield* pathsUnder(value, [section]);
}

/**
 * Reads the value at a list of keys.
 * @param root - Value to read from.
 * @param keys - Keys to follow.
 * @returns The value found.
 */
function valueAt(root: unknown, keys: readonly PathKey[]): unknown {
  return keys.reduce<unknown>((node, key) => Reflect.get(node as object, key), root);
}

/**
 * Lists the wrong-kind values to try at a path: each JSON kind, plus the
 * original wrapped in a list or an object. An array element is never removed:
 * JSON cannot express the sparse array that would leave.
 * @param path - Where the value goes.
 * @returns The values to try, `REMOVED` meaning "remove the key".
 */
function wrongKindsAt(path: IConfigPath): unknown[] {
  const original = valueAt(BASELINE, [...path.parent, path.key]);
  const kinds: unknown[] = [null, 5, true, 'x', '', [], {}, [original], [null], { k: original }];
  return typeof path.key === 'number' ? kinds : [REMOVED, ...kinds];
}

/**
 * Copies the baseline with one value replaced or removed.
 * @param path - Where to change it.
 * @param value - New value, or `REMOVED`.
 * @returns The changed copy.
 */
function changedBaseline(path: IConfigPath, value: unknown): unknown {
  const config = structuredClone(BASELINE);
  const parent = valueAt(config, path.parent) as object;
  if (value === REMOVED) Reflect.deleteProperty(parent, path.key);
  else Reflect.set(parent, path.key, value);
  return config;
}

/**
 * Names one change, for the failure list.
 * @param path - Where the value went.
 * @param value - The value, or `REMOVED`.
 * @returns For example `banks.max.targets.0 = []`.
 */
function changeLabel(path: IConfigPath, value: unknown): string {
  const shown = value === REMOVED ? '(removed)' : JSON.stringify(value);
  return `${[...path.parent, path.key].join('.')} = ${shown}`;
}

/**
 * Runs one gate on its own copy of a config.
 * @param name - Gate name, for the crash line.
 * @param gate - The gate.
 * @param config - Candidate config.
 * @returns How the gate crashed, or '' when it answered with a result.
 */
async function crashAt(name: string, gate: Gate, config: unknown): Promise<string> {
  try {
    const copy = structuredClone(config) as IImporterConfig;
    const result: unknown = await gate(copy);
    const text = JSON.stringify(result) ?? '';
    return RUNTIME_ERROR.test(text) ? `${name} passed on ${text.slice(0, 200)}` : '';
  } catch (error: unknown) {
    return `${name} threw ${String(error)}`;
  }
}

/**
 * Runs every gate on a config, which it first writes to the candidate file.
 * @param config - Candidate config.
 * @returns One line for each gate that crashed.
 */
async function crashesOf(config: unknown): Promise<string[]> {
  writeFileSync(candidatePath, JSON.stringify(config), 'utf8');
  const crashes: string[] = [];
  for (const [name, gate] of Object.entries(GATES)) {
    const crash = await crashAt(name, gate, config);
    if (crash) crashes.push(crash);
  }
  return crashes;
}

/**
 * Lists the failed checks in a report.
 * @param results - Validation results.
 * @returns The failure messages.
 */
function failuresIn(results: IValidationResult[]): string[] {
  return results.filter(result => result.status === 'fail').map(result => result.message);
}

describe('config gates, on a wrong-kind value at any path of a valid config', () => {
  beforeEach(() => {
    vi.stubEnv('PORTAL_CONFIG_PATH', candidatePath);
    vi.stubEnv('PORTAL_ENABLED', '');
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(() => {
    rmSync(candidateDir, { recursive: true, force: true });
    rmSync(storeSeed.dir, { recursive: true, force: true });
  });

  it('every gate accepts the baseline, so each change reaches the check for its own path', async () => {
    writeFileSync(candidatePath, JSON.stringify(BASELINE), 'utf8');
    const startup = new ConfigLoader(candidatePath).load();
    const checkConfig = ConfigValidator.validateOffline(structuredClone(BASELINE));
    const portalValidate = store.validate(structuredClone(BASELINE));
    const portalSave = await store.prepare(structuredClone(BASELINE));
    const portalBoot = await bootPortal();
    expect({
      startup: startup.success,
      checkConfig: failuresIn(checkConfig),
      portalValidate: failuresIn(portalValidate),
      portalSave: portalSave.success,
      portalBoot,
    }).toEqual({ startup: true, checkConfig: [], portalValidate: [], portalSave: true, portalBoot: true });
  });

  it.each(Object.keys(BASELINE))('no gate throws or passes on a runtime error under "%s"', async section => {
    const crashes: string[] = [];
    for (const path of sectionPaths(section)) {
      for (const value of wrongKindsAt(path)) {
        const changed = changedBaseline(path, value);
        const found = await crashesOf(changed);
        const label = changeLabel(path, value);
        crashes.push(...found.map(crash => `${label}: ${crash}`));
      }
    }
    expect(crashes).toEqual([]);
  }, 60_000);
});
