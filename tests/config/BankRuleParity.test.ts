/**
 * Bank rules at every config gate: importer startup
 * (`ConfigLoader.validateBootable`), `--validate` (`validateOffline` and
 * `validateAll`), and the portal's Validate preview and Save. Each case breaks
 * one bank setting in a config every gate accepts. Every gate must refuse it
 * with startup's message, and the portal must show that message once.
 */
import { rmSync } from 'node:fs';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { CREDENTIAL_SPECS } from '../../src/Config/BankCredentialSpecs.js';
import { ConfigLoader } from '../../src/Config/ConfigLoader.js';
import { ConfigValidator } from '../../src/Config/ConfigValidator.js';
import PortalConfigStore from '../../src/Portal/PortalConfigStore.js';
import type { IBankConfig, IImporterConfig } from '../../src/Types/Index.js';
import { isFail, isSuccess } from '../../src/Types/Index.js';
import {
  fakeBankConfigMissingField, fakeImporterConfig, fakeValidBankConfigFor,
} from '../helpers/factories.js';
import { seedConfigDir } from '../helpers/portalFactories.js';

/** Marks a setting the case deletes instead of setting it. */
const MISSING = Symbol('missing');

/** One broken bank setting: how the test names it, the config, and startup's refusal. */
interface IBankCase {
  readonly name: string;
  readonly config: IImporterConfig;
  readonly check: string;
  readonly message: string;
}

const BASE: IImporterConfig = fakeImporterConfig();
const TARGET_PATH = 'banks.discount.targets.0';
const TARGET_CHECK = 'bank.discount.target[0]';
const CREDENTIALS_CHECK = 'bank.discount.credentials';

const NO_ID = 'Missing actualAccountId for discount target 0';
const BAD_ID = 'Invalid actualAccountId format for discount target 0. '
  + 'Expected a UUID like "12345678-1234-1234-1234-123456789abc".';
const BAD_ACCOUNTS = 'Invalid accounts for discount target 0. Must be "all" or a list of account numbers.';
const BAD_RECONCILE = 'discount target 0: "reconcile" must be true or false. Got:';
const BAD_EMAIL = 'Invalid email format for discount.';
const BAD_PHONE = 'Invalid phone number format for discount. Expected an Israeli mobile number.';
const BAD_CARD = 'Invalid card6Digits format for discount: expected exactly 6 digits.';

/**
 * Shows a case value in a test name.
 * @param value - The value the case puts in the config, or {@link MISSING}.
 * @returns `missing`, or the value as JSON.
 */
function shown(value: unknown): string {
  return value === MISSING ? 'missing' : JSON.stringify(value);
}

/**
 * Copies the base config and breaks it at one dotted path.
 * @param path - Dotted path of the setting to break; list indexes are path parts too.
 * @param value - The value to put there, or {@link MISSING} to delete the setting.
 * @returns The broken copy.
 */
function configWith(path: string, value: unknown): IImporterConfig {
  const root = structuredClone(BASE) as unknown as Record<string, unknown>;
  const parts = path.split('.');
  const last = parts.pop() as string;
  const parent = parts.reduce<Record<string, unknown>>(
    (node, part) => node[part] as Record<string, unknown>, root,
  );
  if (value === MISSING) delete parent[last];
  else parent[last] = structuredClone(value);
  return root as unknown as IImporterConfig;
}

/**
 * Builds a case that breaks one setting of discount's first target.
 * @param key - The target setting to break.
 * @param value - The value to put there, or {@link MISSING}.
 * @param message - Startup's refusal.
 * @returns The case.
 */
function targetCase(key: string, value: unknown, message: string): IBankCase {
  const config = configWith(`${TARGET_PATH}.${key}`, value);
  return { name: `target ${key} = ${shown(value)}`, config, check: TARGET_CHECK, message };
}

/**
 * Builds a case that sets one of discount's login fields to a malformed value.
 * @param key - The login field.
 * @param value - The malformed value.
 * @param message - Startup's refusal.
 * @returns The case.
 */
function formatCase(key: string, value: unknown, message: string): IBankCase {
  const config = configWith(`banks.discount.${key}`, value);
  return { name: `discount ${key} = ${shown(value)}`, config, check: CREDENTIALS_CHECK, message };
}

/**
 * Copies the base config with one bank in place of its banks.
 * @param bankId - The bank's key.
 * @param bank - The bank's settings.
 * @returns The copy.
 */
function withBank(bankId: string, bank: IBankConfig): IImporterConfig {
  return { ...structuredClone(BASE), banks: { [bankId]: bank } };
}

const TARGET_CASES: readonly IBankCase[] = [
  targetCase('actualAccountId', MISSING, NO_ID),
  targetCase('actualAccountId', '', NO_ID),
  targetCase('actualAccountId', 5, NO_ID),
  targetCase('actualAccountId', 'not-a-uuid', BAD_ID),
  targetCase('reconcile', 'true', `${BAD_RECONCILE} string`),
  targetCase('reconcile', 1, `${BAD_RECONCILE} number`),
  targetCase('reconcile', {}, `${BAD_RECONCILE} object`),
];

// Startup and --validate only: the portal turns any accounts value into "all"
// or a list without blank entries before it checks the config.
const ACCOUNTS_CASES: readonly IBankCase[] = [
  MISSING, null, [], ['  '], ['1234', ''], 'x', [5],
].map((value) => targetCase('accounts', value, BAD_ACCOUNTS));

// JSON cannot hold a hole, but a config built in code can.
const HOLE_CASES: readonly IBankCase[] = [
  { ...targetCase('accounts', ['1234', , '5678'], BAD_ACCOUNTS), name: 'target accounts with a hole' },
  {
    name: 'targets with a hole',
    config: configWith('banks.discount.targets', [, BASE.banks.discount.targets?.[0]]),
    check: TARGET_CHECK,
    message: 'Invalid target for discount target 0. Must be an object.',
  },
];

const CREDENTIAL_CASES: readonly IBankCase[] = Object.entries(CREDENTIAL_SPECS).flatMap(
  ([bankId, spec]) => spec.required.map((field) => ({
    name: `${bankId} without ${field}`,
    config: withBank(bankId, fakeBankConfigMissingField(bankId, field)),
    check: `bank.${bankId}.credentials`,
    message: `${spec.displayName} requires: ${spec.label}`,
  })),
);

const FORMAT_CASES: readonly IBankCase[] = [
  formatCase('email', 'not-an-email', BAD_EMAIL),
  formatCase('email', 5, BAD_EMAIL),
  formatCase('phoneNumber', '12345', BAD_PHONE),
  formatCase('phoneNumber', 5, BAD_PHONE),
  formatCase('card6Digits', '12345', BAD_CARD),
  formatCase('card6Digits', 123456, BAD_CARD),
];

const REFUSED_CASES = [
  ...TARGET_CASES, ...ACCOUNTS_CASES, ...HOLE_CASES, ...CREDENTIAL_CASES, ...FORMAT_CASES,
];
const PORTAL_CASES = [...TARGET_CASES, ...CREDENTIAL_CASES, ...FORMAT_CASES];

const UNSET_RECONCILE = [MISSING, null].map((value) => ({
  name: shown(value), config: configWith(`${TARGET_PATH}.reconcile`, value),
}));

const BASE_ID = BASE.banks.discount.targets?.[0].actualAccountId;
const FIRST_TARGET_PROBLEM = [
  {
    name: 'actualAccountId',
    target: { actualAccountId: 'x', accounts: [], reconcile: 'yes' },
    message: BAD_ID,
  },
  {
    name: 'accounts',
    target: { actualAccountId: BASE_ID, accounts: [], reconcile: 'yes' },
    message: BAD_ACCOUNTS,
  },
];

describe('bank rules at startup and in --validate', () => {
  beforeAll(() => { vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED'))); });
  afterAll(() => { vi.unstubAllGlobals(); });

  it('accepts the base config every case breaks, with no credentials result', () => {
    const results = ConfigValidator.validateOffline(BASE);

    expect(isSuccess(ConfigLoader.validateBootable(BASE))).toBe(true);
    expect(results.filter((result) => result.status === 'fail')).toEqual([]);
    expect(results.map((result) => result.check)).not.toContain(CREDENTIALS_CHECK);
  });

  it.each(Object.keys(CREDENTIAL_SPECS))('accepts %s with every login field it requires', (bankId) => {
    const config = withBank(bankId, fakeValidBankConfigFor(bankId));

    expect(isSuccess(ConfigLoader.validateBootable(config))).toBe(true);
    expect(ConfigValidator.validateOffline(config).filter((result) => result.status === 'fail')).toEqual([]);
  });

  it.each(REFUSED_CASES)('refuses $name with the startup message', async ({ config, check, message }) => {
    const boot = ConfigLoader.validateBootable(config);

    expect(isFail(boot) && boot.message).toBe(message);
    expect(ConfigValidator.validateOffline(config)).toContainEqual({ status: 'fail', check, message });
    await expect(new ConfigValidator().validateAll(config)).resolves.toContainEqual(
      { status: 'fail', check, message },
    );
  });

  it.each(UNSET_RECONCILE)('accepts a target whose reconcile is $name, as off', ({ config }) => {
    const target = ConfigValidator.validateOffline(config).find((result) => result.check === TARGET_CHECK);

    expect(isSuccess(ConfigLoader.validateBootable(config))).toBe(true);
    expect(target?.status).toBe('pass');
    expect(target?.message).toMatch(/reconcile=false$/);
  });

  it.each(FIRST_TARGET_PROBLEM)('reports a bad $name first, as startup does', ({ target, message }) => {
    const config = configWith(TARGET_PATH, target);

    const boot = ConfigLoader.validateBootable(config);

    expect(isFail(boot) && boot.message).toBe(message);
    expect(ConfigValidator.validateOffline(config).filter((result) => result.check === TARGET_CHECK))
      .toEqual([{ status: 'fail', check: TARGET_CHECK, message }]);
  });
});

describe('bank rules in the portal Validate preview and Save', () => {
  let seeded: { dir: string; path: string };
  let store: PortalConfigStore;

  beforeAll(() => {
    vi.stubEnv('PORTAL_ENABLED', '');
    seeded = seedConfigDir(BASE);
    store = new PortalConfigStore(seeded.path);
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(seeded.dir, { recursive: true, force: true });
  });

  it.each(PORTAL_CASES)('refuses $name with the startup message, once', async ({ config, check, message }) => {
    const saved = await store.prepare(config);

    expect(store.validate(config)).toContainEqual({ status: 'fail', check, message });
    const details = isFail(saved) ? saved.details ?? [] : [];
    expect(details.filter((detail) => detail === message)).toHaveLength(1);
  });

  it.each(UNSET_RECONCILE)('saves a target whose reconcile is $name', async ({ config }) => {
    expect(isSuccess(await store.prepare(config))).toBe(true);
  });

  it('never shows an actualAccountId it refuses', async () => {
    const next = configWith(`${TARGET_PATH}.actualAccountId`, 'leaky-id-SECRET');

    const shownByGates = [
      ConfigLoader.validateBootable(next), ConfigValidator.validateOffline(next),
      store.validate(next), await store.prepare(next),
    ];

    expect(JSON.stringify(shownByGates)).not.toContain('leaky-id-SECRET');
  });
});
