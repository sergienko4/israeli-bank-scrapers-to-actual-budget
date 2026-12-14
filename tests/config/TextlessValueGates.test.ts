/**
 * No config gate throws on a value with no text form. JSON can hold an
 * object whose `toString` is not a function, such as `{"toString": null}`,
 * and reading that object as text throws. Importer startup
 * (`ConfigLoader.validateBootable`), `--validate` (`validateOffline` and
 * `validateAll`), and the portal's Validate preview and Save must each answer
 * such a value at every setting of a full config, without throwing and
 * without a raw conversion error in the answer.
 */
import { rmSync } from 'node:fs';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ConfigLoader } from '../../src/Config/ConfigLoader.js';
import { ConfigValidator } from '../../src/Config/ConfigValidator.js';
import PortalConfigStore from '../../src/Portal/PortalConfigStore.js';
import type { IImporterConfig } from '../../src/Types/Index.js';
import { fakeImporterConfig, fakeTelegramConfig } from '../helpers/factories.js';
import { fakeGoogleConfig, fakePortalConfig, seedConfigDir } from '../helpers/portalFactories.js';

/** An object JSON can hold that has no text form. */
const TEXTLESS = { toString: null };

/** What a gate shows when it caught a conversion error and passed its text on. */
const RAW_ERROR = /Cannot convert object to primitive value|is not a function|Cannot read properties of|is not iterable|Spread syntax requires/;

/** Env settings that win over the portal config when set. */
const PORTAL_ENV_OVERRIDES = [
  'PORTAL_ENABLED', 'PORTAL_HOST', 'PORTAL_PORT', 'PORTAL_SECURE_COOKIES',
  'PORTAL_TRUST_PROXY', 'PORTAL_APP_ENABLED', 'PORTAL_APP_REDIRECT_URIS',
] as const;

/** A config with every section set and on, so every gate checks every setting. */
const BASE: IImporterConfig = fakeImporterConfig({
  notifications: {
    enabled: true,
    maxTransactions: 5,
    telegram: fakeTelegramConfig({
      messageFormat: 'compact', showTransactions: 'new', listenForCommands: true,
      enableReceiptImport: false, allowedUserIds: [123456789],
    }),
    webhook: { url: 'https://hooks.example.com/importer', format: 'slack' },
  },
  logConfig: { format: 'words', level: 'info', logDir: './logs' },
  categorization: { mode: 'translate', translations: [{ fromPayee: 'שופרסל', toPayee: 'Shufersal' }] },
  spendingWatch: [{ alertFromAmount: 100, numOfDayToCount: 1, watchPayees: ['Shufersal'] }],
  delayBetweenBanks: 0,
  portal: fakePortalConfig({
    authMode: 'both', secureCookies: false, google: fakeGoogleConfig(),
    app: { enabled: true, redirectUris: ['bankimporter://auth'], accessTokenTtlMinutes: 15, refreshTokenTtlDays: 60 },
  }),
});
const BANK = Object.keys(BASE.banks)[0];

/** Settings the base config leaves out, each set to a textless value. */
const OPTIONAL_PATHS = [
  `banks.${BANK}.startDate`, `banks.${BANK}.twoFactorTimeout`, `banks.${BANK}.targets.0.accountName`,
  'scrapingTimeoutMs',
];

/** List settings, each set to a list holding one textless entry. */
const LIST_PATHS = [
  `banks.${BANK}.targets`, `banks.${BANK}.targets.0.accounts`, 'notifications.telegram.allowedUserIds',
  'categorization.translations', 'spendingWatch', 'spendingWatch.0.watchPayees',
  'portal.google.allowedEmails', 'portal.app.redirectUris',
];

/**
 * Lists the dotted path of every section and setting in a config.
 * @param node - The config, or a part of it.
 * @param prefix - The path to `node`; empty at the root.
 * @returns Each path, a section before the settings inside it.
 */
function settingPaths(node: unknown, prefix = ''): string[] {
  const own = prefix === '' ? [] : [prefix];
  if (node === null || typeof node !== 'object') return own;
  const inner = Object.entries(node).flatMap(
    ([key, child]) => settingPaths(child, prefix === '' ? key : `${prefix}.${key}`),
  );
  return [...own, ...inner];
}

/**
 * Copies the base config and sets one dotted path, creating missing sections.
 * @param path - Dotted path of the setting to set.
 * @param value - The value to put there.
 * @returns The changed copy.
 */
function configWith(path: string, value: unknown): IImporterConfig {
  const root = structuredClone(BASE) as unknown as Record<string, unknown>;
  const parts = path.split('.');
  const last = parts.pop() as string;
  const parent = parts.reduce<Record<string, unknown>>((node, part) => {
    const child = node[part];
    if (child === null || typeof child !== 'object') node[part] = {};
    return node[part] as Record<string, unknown>;
  }, root);
  parent[last] = structuredClone(value);
  return root as unknown as IImporterConfig;
}

const CASES = [
  ...[...new Set([...settingPaths(BASE), ...OPTIONAL_PATHS])].map((path) => ({
    name: `${path} = {"toString":null}`, config: configWith(path, TEXTLESS),
  })),
  ...LIST_PATHS.map((path) => ({
    name: `${path} = [{"toString":null}]`, config: configWith(path, [TEXTLESS]),
  })),
];

describe('config gates given a value with no text form', () => {
  let seeded: { dir: string; path: string };
  let store: PortalConfigStore;
  let gates: Record<string, (config: IImporterConfig) => unknown>;

  beforeAll(() => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    // These env settings win over the config; blank means unset, so each case reads the config.
    for (const key of PORTAL_ENV_OVERRIDES) vi.stubEnv(key, '');
    seeded = seedConfigDir(BASE);
    store = new PortalConfigStore(seeded.path);
    gates = {
      'startup': (config) => ConfigLoader.validateBootable(config),
      '--validate offline': (config) => ConfigValidator.validateOffline(config),
      '--validate': (config) => new ConfigValidator().validateAll(config),
      'portal Validate': (config) => store.validate(config),
      'portal Save': (config) => store.prepare(config),
    };
  });
  afterAll(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(seeded.dir, { recursive: true, force: true });
  });

  it('starts from a config that startup, the offline checks and Save accept', async () => {
    const offlineFailures = ConfigValidator.validateOffline(BASE).filter((result) => result.status === 'fail');
    const saved = await store.prepare(BASE);

    expect({ startup: ConfigLoader.validateBootable(BASE).success, offlineFailures, saved: saved.success })
      .toEqual({ startup: true, offlineFailures: [], saved: true });
  });

  it.each(CASES)('answers $name at every gate', async ({ config }) => {
    const problems: string[] = [];
    for (const [gate, run] of Object.entries(gates)) {
      try {
        const raw = RAW_ERROR.exec(JSON.stringify(await run(config)));
        if (raw) problems.push(`${gate} answered: ${raw[0]}`);
      } catch (error: unknown) {
        problems.push(`${gate} threw: ${error instanceof Error ? error.message : typeof error}`);
      }
    }

    expect(problems).toEqual([]);
  });
});
