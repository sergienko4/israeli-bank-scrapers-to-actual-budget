/**
 * The on/off settings rule at both config gates: importer startup
 * (`ConfigLoader.validateBootable`) and `--validate` (`validateOffline`).
 * The portal shows both gates' problems as one list, so a refused
 * notification setting must get the same message from both. Portal settings
 * stop only the portal, so importer startup never refuses them.
 */
import { describe, expect, it } from 'vitest';

import { ConfigLoader } from '../../src/Config/ConfigLoader.js';
import { ConfigValidator } from '../../src/Config/ConfigValidator.js';
import type { IValidationResult } from '../../src/Config/Validators/ValidationResult.js';
import type { IImporterConfig } from '../../src/Types/Index.js';
import { isFail, isSuccess } from '../../src/Types/Index.js';
import { fakeImporterConfig, fakeTelegramConfig } from '../helpers/factories.js';
import { fakePortalConfig } from '../helpers/portalFactories.js';

/** An on/off setting: the dotted path of its block, and its key there. */
interface ISetting {
  readonly scope: string;
  readonly key: string;
}

/** A value the rule refuses, and the type its message shows. */
interface IRefusedValue {
  readonly value: unknown;
  readonly shown: string;
}

const NOTIFICATION_SETTINGS: readonly ISetting[] = [
  { scope: 'notifications', key: 'enabled' },
  { scope: 'notifications.telegram', key: 'listenForCommands' },
  { scope: 'notifications.telegram', key: 'enableReceiptImport' },
];

const PORTAL_SETTINGS: readonly ISetting[] = [
  { scope: 'portal', key: 'enabled' },
  { scope: 'portal', key: 'secureCookies' },
  { scope: 'portal.app', key: 'enabled' },
];

const REFUSED: readonly IRefusedValue[] = [
  { value: 'true', shown: 'string' },
  { value: 'false', shown: 'string' },
  { value: '', shown: 'string' },
  { value: 1, shown: 'number' },
  { value: 0, shown: 'number' },
  { value: [], shown: 'object' },
  { value: {}, shown: 'object' },
];

const ACCEPTED: readonly { readonly value: unknown }[] = [
  { value: true }, { value: false }, { value: null }, { value: undefined },
];

/**
 * Names the check an on/off setting reports under.
 * @param setting - The setting.
 * @returns Its tag, such as `portal.secureCookies`.
 */
function tagOf(setting: ISetting): string {
  return `${setting.scope}.${setting.key}`;
}

const ON_OFF_CHECKS = new Set([...NOTIFICATION_SETTINGS, ...PORTAL_SETTINGS].map(tagOf));

/**
 * Pairs every setting with every value under test.
 * @param settings - The settings to set.
 * @param values - The values to give each setting.
 * @returns One case per pair, named by the setting's tag.
 */
function casesFor<T extends { readonly value: unknown }>(
  settings: readonly ISetting[], values: readonly T[],
): (T & { setting: ISetting; tag: string })[] {
  return settings.flatMap((setting) => values.map((entry) => ({ ...entry, setting, tag: tagOf(setting) })));
}

/**
 * Builds a config both gates accept — notifications on through a valid
 * Telegram channel, and a bootable portal with app sign-in off — then sets
 * one on/off setting to the value under test.
 * @param setting - The setting to set.
 * @param value - The value under test, possibly malformed.
 * @returns The config.
 */
function configWith(setting: ISetting, value: unknown): IImporterConfig {
  const config = fakeImporterConfig({
    notifications: { enabled: true, telegram: fakeTelegramConfig() },
    portal: fakePortalConfig({ app: { enabled: false } }),
  });
  const block = setting.scope.split('.').reduce<Record<string, unknown>>(
    (node, part) => node[part] as Record<string, unknown>,
    config as unknown as Record<string, unknown>,
  );
  block[setting.key] = value;
  return config;
}

/**
 * Builds the message every gate gives for a refused value.
 * @param setting - The refused setting.
 * @param shown - The type of the refused value, the only part of it shown.
 * @returns The expected message.
 */
function refusal(setting: ISetting, shown: string): string {
  return `${setting.scope}: "${setting.key}" must be true or false. Got: ${shown}`;
}

/**
 * Runs the offline checks and keeps the on/off results.
 * @param config - The config to check.
 * @returns The results tagged with an on/off setting.
 */
function onOffResults(config: IImporterConfig): IValidationResult[] {
  return ConfigValidator.validateOffline(config).filter((result) => ON_OFF_CHECKS.has(result.check));
}

describe('notification on/off settings at startup and in --validate', () => {
  it.each(casesFor(NOTIFICATION_SETTINGS, REFUSED))(
    'refuses $tag = $value at both gates with one message that shows only $shown',
    ({ setting, value, shown }) => {
      const config = configWith(setting, value);

      const boot = ConfigLoader.validateBootable(config);

      expect(isFail(boot) && boot.message).toBe(refusal(setting, shown));
      expect(onOffResults(config)).toEqual([
        { status: 'fail', check: tagOf(setting), message: refusal(setting, shown) },
      ]);
    },
  );

  it('checks the settings of a disabled block too', () => {
    const setting = { scope: 'notifications.telegram', key: 'listenForCommands' };
    const telegram = { ...fakeTelegramConfig(), listenForCommands: 'yes' };
    const config = fakeImporterConfig({
      notifications: { enabled: false, telegram },
    } as unknown as Partial<IImporterConfig>);

    const boot = ConfigLoader.validateBootable(config);

    expect(isFail(boot) && boot.message).toBe(refusal(setting, 'string'));
    expect(onOffResults(config)).toEqual([
      { status: 'fail', check: tagOf(setting), message: refusal(setting, 'string') },
    ]);
  });

  it('runs no channel check when enabled itself is refused, as startup stops there', () => {
    const notifications = { enabled: 'true', telegram: { botToken: 'not-a-token', chatId: '' } };
    const config = fakeImporterConfig({ notifications } as unknown as Partial<IImporterConfig>);

    const checks = ConfigValidator.validateOffline(config).map((result) => result.check);

    expect(checks).toContain('notifications.enabled');
    expect(checks.filter((check) => check.startsWith('telegram.'))).toEqual([]);
  });
});

describe('portal on/off settings in --validate', () => {
  it.each(casesFor(PORTAL_SETTINGS, REFUSED))(
    'refuses $tag = $value with a message that shows only $shown, without stopping imports',
    ({ setting, value, shown }) => {
      const config = configWith(setting, value);

      const boot = ConfigLoader.validateBootable(config);

      expect(isSuccess(boot)).toBe(true);
      expect(onOffResults(config)).toEqual([
        { status: 'fail', check: tagOf(setting), message: refusal(setting, shown) },
      ]);
    },
  );
});

describe('accepted on/off values', () => {
  it.each(casesFor([...NOTIFICATION_SETTINGS, ...PORTAL_SETTINGS], ACCEPTED))(
    'accepts $tag = $value at both gates, with no on/off result',
    ({ setting, value }) => {
      const config = configWith(setting, value);

      expect(isSuccess(ConfigLoader.validateBootable(config))).toBe(true);
      expect(onOffResults(config)).toEqual([]);
    },
  );

  it.each([
    { name: 'a null telegram block', overrides: { notifications: { enabled: true, telegram: null } } },
    { name: 'notifications written as text', overrides: { notifications: 'on' } },
    { name: 'a null portal block', overrides: { portal: null } },
    { name: 'portal written as text', overrides: { portal: 'on' } },
    { name: 'an app block written as a number', overrides: { portal: { enabled: false, app: 5 } } },
  ])('gives no on/off result and does not throw for $name', ({ overrides }) => {
    const config = fakeImporterConfig(overrides as unknown as Partial<IImporterConfig>);

    expect(() => ConfigLoader.validateBootable(config)).not.toThrow();
    expect(onOffResults(config)).toEqual([]);
  });
});
