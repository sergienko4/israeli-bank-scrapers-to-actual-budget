/**
 * The rule for settings that turn something on or off: unset or null means
 * off; any other value must be `true` or `false`.
 *
 * The code reads these settings in two ways: some checks treat any truthy
 * value, such as `"false"`, as on, while others treat anything but `true` as
 * off. Refusing other values gives each setting one meaning. Shared by
 * importer startup, the offline checks and portal startup, so all refuse the
 * same values with the same message.
 */
import type { INotificationConfig, IPortalConfig } from '../../Types/Index.js';
import { fail, type IValidationResult } from './ValidationResult.js';

/** One on/off setting: the dotted path of its block, its key there, and its value. */
interface IOnOffSetting {
  readonly scope: string;
  readonly key: string;
  readonly value: unknown;
}

/**
 * Describes what is wrong with an on/off setting. Unset or null means off;
 * any other value must be `true` or `false`. A refused value is shown by its
 * type only, so no text from the config is echoed.
 * @param scope - The dotted path of the setting's block, used in the message.
 * @param key - The setting's key in that block.
 * @param value - The configured value, if any.
 * @returns The problem, or false when the value is unset, null or a boolean.
 */
export function onOffProblem(scope: string, key: string, value: unknown): string | false {
  if (value === undefined || value === null || typeof value === 'boolean') return false;
  return `${scope}: "${key}" must be true or false. Got: ${typeof value}`;
}

/**
 * Builds a failing result for each refused setting, tagged `<scope>.<key>`.
 * @param settings - The settings to check, in config order.
 * @returns One fail result per refused setting; none when all are allowed.
 */
function refusedSettings(settings: readonly IOnOffSetting[]): IValidationResult[] {
  return settings.flatMap(({ scope, key, value }) => {
    const problem = onOffProblem(scope, key, value);
    return problem === false ? [] : [fail(`${scope}.${key}`, problem)];
  });
}

/**
 * Checks the on/off settings of the notifications block, also when the block
 * is disabled. The block comes from external JSON, so a missing or malformed
 * block, or Telegram block, gives no result rather than an error.
 * @param notifications - The notifications block, if any.
 * @returns One fail result per refused setting, in config order.
 */
export function notificationOnOffResults(notifications?: INotificationConfig): IValidationResult[] {
  const telegram = notifications?.telegram;
  const scope = 'notifications.telegram';
  return refusedSettings([
    { scope: 'notifications', key: 'enabled', value: notifications?.enabled },
    { scope, key: 'listenForCommands', value: telegram?.listenForCommands },
    { scope, key: 'enableReceiptImport', value: telegram?.enableReceiptImport },
  ]);
}

/**
 * Checks the on/off settings of the portal block. The block comes from
 * external JSON, so a missing or malformed block, or app block, gives no
 * result rather than an error.
 * @param portal - The portal block, if any.
 * @returns One fail result per refused setting, in config order.
 */
export function portalOnOffResults(portal?: IPortalConfig): IValidationResult[] {
  return refusedSettings([
    { scope: 'portal', key: 'enabled', value: portal?.enabled },
    { scope: 'portal', key: 'secureCookies', value: portal?.secureCookies },
    { scope: 'portal.app', key: 'enabled', value: portal?.app?.enabled },
  ]);
}
