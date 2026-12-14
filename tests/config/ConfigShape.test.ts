/**
 * Malformed config shapes at every config gate: importer startup
 * (`ConfigLoader.validateBootable`), `--validate` (`validateOffline` and
 * `validateAll`), and the portal's Validate preview and Save. Each case breaks
 * one part of a config every gate accepts. Every gate must refuse it with
 * startup's message, and none may throw.
 */
import { rmSync } from 'node:fs';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ConfigLoader } from '../../src/Config/ConfigLoader.js';
import { ConfigValidator } from '../../src/Config/ConfigValidator.js';
import PortalConfigStore from '../../src/Portal/PortalConfigStore.js';
import type { IImporterConfig } from '../../src/Types/Index.js';
import { isFail, isSuccess } from '../../src/Types/Index.js';
import { fakeImporterConfig } from '../helpers/factories.js';
import { seedConfigDir } from '../helpers/portalFactories.js';

/** Marks a setting the case deletes instead of setting it. */
const MISSING = Symbol('missing');

/** One malformed config: the dotted path it breaks, the value put there, and the refusal. */
interface IShapeCase {
  readonly path: string;
  readonly value: unknown;
  readonly check: string;
  readonly message: string;
}

const BASE: IImporterConfig = fakeImporterConfig({
  notifications: { enabled: true, webhook: { url: 'https://hooks.example.com/x', format: 'slack' } },
  spendingWatch: [{ alertFromAmount: 5000, numOfDayToCount: 7 }],
});

const NO_BANKS = 'No bank credentials configured. Please set environment variables or use config.json';
const BANKS_NOT_KEYED = '"banks" must be an object keyed by bank name. Got:';
const BAD_ENTRY = 'discount: config must be a non-null object';
const NO_TARGETS = 'No targets configured for discount. At least one target is required.';
const BAD_TARGET = 'Invalid target for discount target 0. Must be an object.';
const NO_SERVER_URL = 'ACTUAL_SERVER_URL is required (set via environment variable or config.json)';
const BAD_SERVER_URL = 'Invalid serverURL format. Must start with http:// or https://';
const NO_WEBHOOK_URL = 'Webhook url is required when webhook notifications are configured';
const BAD_WEBHOOK_URL = 'Invalid webhook url format. Must start with http:// or https://';

const ACTUAL_CASES: readonly IShapeCase[] = [
  { path: 'actual', value: MISSING, check: 'actual', message: '"actual" must be an object. Got: missing' },
  { path: 'actual', value: null, check: 'actual', message: '"actual" must be an object. Got: null' },
  { path: 'actual', value: 'x', check: 'actual', message: '"actual" must be an object. Got: string' },
  { path: 'actual', value: [], check: 'actual', message: '"actual" must be an object. Got: array' },
  { path: 'actual.init', value: null, check: 'actual', message: 'actual: "init" must be an object. Got: null' },
  { path: 'actual.init', value: 'x', check: 'actual', message: 'actual: "init" must be an object. Got: string' },
  { path: 'actual.budget', value: null, check: 'actual', message: 'actual: "budget" must be an object. Got: null' },
  { path: 'actual.init.serverURL', value: MISSING, check: 'actual.serverURL', message: NO_SERVER_URL },
  { path: 'actual.init.serverURL', value: null, check: 'actual.serverURL', message: NO_SERVER_URL },
  { path: 'actual.init.serverURL', value: '', check: 'actual.serverURL', message: NO_SERVER_URL },
  {
    path: 'actual.init.serverURL', value: 5, check: 'actual.serverURL',
    message: 'actual.init: "serverURL" must be a string. Got: number',
  },
  { path: 'actual.init.serverURL', value: 'ftp://u:p@h', check: 'actual.serverURL', message: BAD_SERVER_URL },
];

const BANK_CASES: readonly IShapeCase[] = [
  { path: 'banks', value: MISSING, check: 'banks', message: NO_BANKS },
  { path: 'banks', value: null, check: 'banks', message: NO_BANKS },
  { path: 'banks', value: {}, check: 'banks', message: NO_BANKS },
  { path: 'banks', value: 'x', check: 'banks', message: `${BANKS_NOT_KEYED} string` },
  { path: 'banks', value: [], check: 'banks', message: `${BANKS_NOT_KEYED} array` },
  { path: 'banks', value: [BASE.banks.discount], check: 'banks', message: `${BANKS_NOT_KEYED} array` },
  { path: 'banks.discount', value: null, check: 'bank.discount', message: BAD_ENTRY },
  { path: 'banks.discount', value: [], check: 'bank.discount', message: BAD_ENTRY },
  { path: 'banks.discount.targets', value: MISSING, check: 'bank.discount.targets', message: NO_TARGETS },
  { path: 'banks.discount.targets', value: {}, check: 'bank.discount.targets', message: NO_TARGETS },
  { path: 'banks.discount.targets', value: 'x', check: 'bank.discount.targets', message: NO_TARGETS },
  { path: 'banks.discount.targets', value: 5, check: 'bank.discount.targets', message: NO_TARGETS },
  { path: 'banks.discount.targets', value: [], check: 'bank.discount.targets', message: NO_TARGETS },
  { path: 'banks.discount.targets.0', value: null, check: 'bank.discount.target[0]', message: BAD_TARGET },
  { path: 'banks.discount.targets.0', value: 'x', check: 'bank.discount.target[0]', message: BAD_TARGET },
  { path: 'banks.discount.targets.0', value: [], check: 'bank.discount.target[0]', message: BAD_TARGET },
];

const OPTIONAL_CASES: readonly IShapeCase[] = [
  { path: 'notifications.webhook.url', value: MISSING, check: 'webhook.url', message: NO_WEBHOOK_URL },
  {
    path: 'notifications.webhook.url', value: 5, check: 'webhook.url',
    message: 'notifications.webhook: "url" must be a string. Got: number',
  },
  { path: 'notifications.webhook.url', value: 'httpx://h', check: 'webhook.url', message: BAD_WEBHOOK_URL },
  { path: 'notifications.webhook.url', value: 'ftp://h', check: 'webhook.url', message: BAD_WEBHOOK_URL },
  { path: 'spendingWatch', value: [null], check: 'spendingWatch', message: 'spendingWatch[0] must be an object. Got: null' },
  { path: 'spendingWatch', value: ['x'], check: 'spendingWatch', message: 'spendingWatch[0] must be an object. Got: string' },
  { path: 'spendingWatch', value: [5], check: 'spendingWatch', message: 'spendingWatch[0] must be an object. Got: number' },
  { path: 'spendingWatch', value: [[]], check: 'spendingWatch', message: 'spendingWatch[0] must be an object. Got: array' },
];

const CASES: readonly IShapeCase[] = [...ACTUAL_CASES, ...BANK_CASES, ...OPTIONAL_CASES];

const TOP_LEVEL_CASES: readonly { readonly value: unknown; readonly shown: string }[] = [
  { value: [], shown: 'array' }, { value: 'x', shown: 'string' }, { value: 5, shown: 'number' },
];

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

describe('malformed config at startup and in --validate', () => {
  beforeAll(() => { vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED'))); });
  afterAll(() => { vi.unstubAllGlobals(); });

  it('accepts the base config every case breaks', () => {
    expect(isSuccess(ConfigLoader.validateBootable(BASE))).toBe(true);
    expect(ConfigValidator.validateOffline(BASE).filter((result) => result.status === 'fail')).toEqual([]);
  });

  it.each(TOP_LEVEL_CASES)('refuses a top-level $shown with one config result', async ({ value, shown }) => {
    const config = value as IImporterConfig;
    const message = `Config must be a JSON object. Got: ${shown}`;

    const boot = ConfigLoader.validateBootable(config);

    expect(isFail(boot) && boot.message).toBe(message);
    expect(ConfigValidator.validateOffline(config)).toEqual([{ status: 'fail', check: 'config', message }]);
    await expect(new ConfigValidator().validateAll(config)).resolves.toEqual([
      { status: 'fail', check: 'config', message },
    ]);
  });

  it.each(CASES)('refuses $path = $value with the startup message', async ({ path, value, check, message }) => {
    const config = configWith(path, value);

    const boot = ConfigLoader.validateBootable(config);

    expect(isFail(boot) && boot.message).toBe(message);
    expect(ConfigValidator.validateOffline(config)).toContainEqual({ status: 'fail', check, message });
    await expect(new ConfigValidator().validateAll(config)).resolves.toContainEqual(
      { status: 'fail', check, message },
    );
  });
});

describe('malformed config in the portal Validate preview and Save', () => {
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

  it('saves the base config every case breaks', async () => {
    expect(isSuccess(await store.prepare(structuredClone(BASE)))).toBe(true);
  });

  it.each(CASES)('refuses $path = $value with the startup message', async ({ path, value, check, message }) => {
    const next = configWith(path, value);

    const saved = await store.prepare(next);

    expect(store.validate(next)).toContainEqual({ status: 'fail', check, message });
    const details = isFail(saved) ? saved.details ?? [] : [];
    expect(details.filter((detail) => detail === message)).toHaveLength(1);
  });

  it('never shows the server URL it refuses, which can hold a user name and password', async () => {
    const next = configWith('actual.init.serverURL', 'ftp://user:secret@h');

    const shown = [
      ConfigLoader.validateBootable(next), ConfigValidator.validateOffline(next),
      store.validate(next), await store.prepare(next),
    ];

    expect(JSON.stringify(shown)).not.toContain('user:secret');
  });
});
