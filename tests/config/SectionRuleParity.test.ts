/**
 * Actual and notification rules at every config gate: importer startup
 * (`ConfigLoader.validateBootable`), `--validate` (`validateOffline` and
 * `validateAll`), and the portal's Validate preview and Save. Each case breaks
 * one setting in a config every gate accepts. Every gate must refuse it with
 * startup's message, the portal must show that message once, and no gate may
 * show the refused value.
 */
import { rmSync } from 'node:fs';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ConfigLoader } from '../../src/Config/ConfigLoader.js';
import { ConfigValidator } from '../../src/Config/ConfigValidator.js';
import PortalConfigStore from '../../src/Portal/PortalConfigStore.js';
import type { IImporterConfig } from '../../src/Types/Index.js';
import { isFail, isSuccess } from '../../src/Types/Index.js';
import { fakeImporterConfig, fakeTelegramConfig, fakeUuid } from '../helpers/factories.js';
import { seedConfigDir } from '../helpers/portalFactories.js';

/** Marks a setting the case deletes instead of setting it. */
const MISSING = Symbol('missing');

/** One setting the cases break: its dotted path and the `--validate` check that refuses it. */
interface ISetting {
  readonly path: string;
  readonly check: string;
}

/** One broken setting: how the test names it, the config, and startup's refusal. */
interface ISectionCase {
  readonly name: string;
  readonly config: IImporterConfig;
  readonly check: string;
  readonly message: string;
}

const BASE: IImporterConfig = fakeImporterConfig({
  notifications: {
    enabled: true,
    telegram: fakeTelegramConfig(),
    webhook: { url: 'https://hooks.example.com/importer' },
  },
});

const PASSWORD: ISetting = { path: 'actual.init.password', check: 'actual.password' };
const SYNC_ID: ISetting = { path: 'actual.budget.syncId', check: 'actual.syncId' };
const BOT_TOKEN: ISetting = { path: 'notifications.telegram.botToken', check: 'telegram.botToken' };
const CHAT_ID: ISetting = { path: 'notifications.telegram.chatId', check: 'telegram.chatId' };
const MESSAGE_FORMAT: ISetting = {
  path: 'notifications.telegram.messageFormat', check: 'telegram.messageFormat',
};
const SHOW_TRANSACTIONS: ISetting = {
  path: 'notifications.telegram.showTransactions', check: 'telegram.showTransactions',
};
const WEBHOOK_FORMAT: ISetting = { path: 'notifications.webhook.format', check: 'webhook.format' };

const PASSWORD_REQUIRED = 'ACTUAL_PASSWORD is required (set via environment variable or config.json)';
const SYNC_ID_REQUIRED = 'ACTUAL_BUDGET_SYNC_ID is required (set via environment variable or config.json)';
const BAD_SYNC_ID = 'Invalid ACTUAL_BUDGET_SYNC_ID format. '
  + 'Expected a UUID like "12345678-1234-1234-1234-123456789abc".';
const TOKEN_REQUIRED = 'Telegram botToken is required';
const BAD_TOKEN = 'Invalid botToken format. Expected: "123456789:ABCdef..."';
const CHAT_REQUIRED = 'Telegram chatId is required';
const BAD_MESSAGE_FORMAT = 'Invalid messageFormat. Must be one of: summary, compact, ledger, emoji';
const BAD_SHOW_TRANSACTIONS = 'Invalid showTransactions. Must be one of: new, all, none';
const BAD_WEBHOOK_FORMAT = 'Invalid webhook format. Must be one of: plain, slack, discord';

/** Values that leave a setting unset. */
const UNSET: readonly unknown[] = [MISSING, '', null];

/**
 * Shows a case value in a test name.
 * @param value - The value the case puts in the config, or {@link MISSING}.
 * @returns `missing`, or the value as JSON.
 */
function shown(value: unknown): string {
  return value === MISSING ? 'missing' : JSON.stringify(value);
}

/**
 * Copies a config and changes it at one dotted path.
 * @param path - Dotted path of the setting to change.
 * @param value - The value to put there, or {@link MISSING} to delete the setting.
 * @param base - The config to copy.
 * @returns The changed copy.
 */
function configWith(path: string, value: unknown, base: IImporterConfig = BASE): IImporterConfig {
  const root = structuredClone(base) as unknown as Record<string, unknown>;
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
 * Builds a case for each value that breaks one setting.
 * @param setting - The setting to break.
 * @param values - The values to put there; {@link MISSING} deletes the setting.
 * @param message - Startup's refusal of every value.
 * @returns One case per value.
 */
function refusals(setting: ISetting, values: readonly unknown[], message: string): ISectionCase[] {
  return values.map((value) => ({
    name: `${setting.path} = ${shown(value)}`,
    config: configWith(setting.path, value),
    check: setting.check,
    message,
  }));
}

/**
 * Builds a config for each value a setting accepts.
 * @param setting - The setting to set.
 * @param values - The values to put there; {@link MISSING} deletes the setting.
 * @returns One named config per value.
 */
function accepts(setting: ISetting, values: readonly unknown[]) {
  return values.map((value) => ({
    name: `${setting.path} = ${shown(value)}`,
    config: configWith(setting.path, value),
    check: setting.check,
  }));
}

const REFUSED_CASES: readonly ISectionCase[] = [
  ...refusals(PASSWORD, UNSET, PASSWORD_REQUIRED),
  ...refusals(SYNC_ID, UNSET, SYNC_ID_REQUIRED),
  ...refusals(SYNC_ID, ['not-a-uuid', 5, [fakeUuid()]], BAD_SYNC_ID),
  ...refusals(BOT_TOKEN, UNSET, TOKEN_REQUIRED),
  ...refusals(BOT_TOKEN, ['bad-token', ':no-bot-id', 5, { toString: null }, [{ toString: null }]], BAD_TOKEN),
  ...refusals(CHAT_ID, UNSET, CHAT_REQUIRED),
  ...refusals(MESSAGE_FORMAT, ['bogus', 'Summary', 5, true, ['summary']], BAD_MESSAGE_FORMAT),
  ...refusals(SHOW_TRANSACTIONS, ['bogus', 5, true], BAD_SHOW_TRANSACTIONS),
  ...refusals(WEBHOOK_FORMAT, ['bogus', 5, true], BAD_WEBHOOK_FORMAT),
];

const ACCEPTED_CHOICES = [
  ...accepts(MESSAGE_FORMAT, [...UNSET, 'summary', 'compact', 'ledger', 'emoji']),
  ...accepts(SHOW_TRANSACTIONS, [...UNSET, 'new', 'all', 'none']),
  ...accepts(WEBHOOK_FORMAT, [...UNSET, 'slack', 'discord', 'plain']),
];

const NOTIFICATIONS_OFF = configWith('notifications.enabled', false);
const CHOICES_WHILE_OFF = [MESSAGE_FORMAT, SHOW_TRANSACTIONS, WEBHOOK_FORMAT].map((setting) => ({
  name: setting.path, config: configWith(setting.path, 'bogus', NOTIFICATIONS_OFF),
}));

const LEAKS = [SYNC_ID, BOT_TOKEN, MESSAGE_FORMAT, SHOW_TRANSACTIONS, WEBHOOK_FORMAT].map(
  (setting) => ({ name: setting.path, setting, value: `leaky-${setting.check}-SECRET` }),
);

beforeAll(() => { vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED'))); });
afterAll(() => { vi.unstubAllGlobals(); });

describe('Actual and notification rules at startup and in --validate', () => {
  it('accepts the base config every case breaks', () => {
    expect(isSuccess(ConfigLoader.validateBootable(BASE))).toBe(true);
    expect(ConfigValidator.validateOffline(BASE).filter((result) => result.status === 'fail')).toEqual([]);
  });

  it.each(REFUSED_CASES)('refuses $name with the startup message', async ({ config, check, message }) => {
    const boot = ConfigLoader.validateBootable(config);

    expect(isFail(boot) && boot.message).toBe(message);
    expect(ConfigValidator.validateOffline(config)).toContainEqual({ status: 'fail', check, message });
    await expect(new ConfigValidator().validateAll(config)).resolves.toContainEqual(
      { status: 'fail', check, message },
    );
  });

  it.each(ACCEPTED_CHOICES)('accepts $name without adding a report line', ({ config, check }) => {
    const results = ConfigValidator.validateOffline(config);

    expect(isSuccess(ConfigLoader.validateBootable(config))).toBe(true);
    expect(results.filter((result) => result.status === 'fail')).toEqual([]);
    expect(results.filter((result) => result.check === check)).toEqual([]);
  });

  it.each(CHOICES_WHILE_OFF)('ignores a bad $name while notifications are off, as startup does', ({ config }) => {
    expect(isSuccess(ConfigLoader.validateBootable(config))).toBe(true);
    expect(ConfigValidator.validateOffline(config).filter((result) => result.status === 'fail')).toEqual([]);
  });
});

describe('Actual and notification rules in the portal Validate preview and Save', () => {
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

  it.each(REFUSED_CASES)('refuses $name with the startup message, once', async ({ config, check, message }) => {
    const saved = await store.prepare(config);

    expect(store.validate(config)).toContainEqual({ status: 'fail', check, message });
    const details = isFail(saved) ? saved.details ?? [] : [];
    expect(details.filter((detail) => detail === message)).toHaveLength(1);
  });

  it.each(ACCEPTED_CHOICES)('saves $name', async ({ config }) => {
    expect(isSuccess(await store.prepare(config))).toBe(true);
  });

  it.each(LEAKS)('never shows a $name it refuses', async ({ setting, value }) => {
    const next = configWith(setting.path, value);

    const shownByGates = [
      ConfigLoader.validateBootable(next), ConfigValidator.validateOffline(next),
      await new ConfigValidator().validateAll(next), store.validate(next), await store.prepare(next),
    ];

    expect(JSON.stringify(shownByGates)).not.toContain(value);
  });
});
