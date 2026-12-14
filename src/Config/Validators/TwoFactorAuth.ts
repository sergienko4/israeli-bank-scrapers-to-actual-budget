/**
 * Validation of a bank's `twoFactorAuth`: whether the importer asks for the
 * bank's one-time code. Shared by the boot validator and the offline checker,
 * so both refuse the same values with the same message.
 *
 * Unset or null means off; any other value must be `true` or `false`,
 * because the code reads anything else in two ways: the code prompt and
 * the retry rule treat any truthy value, such as `"false"`, as on, while
 * the group-chat warning treats anything but `true` as off.
 */
import { onOffProblem } from './OnOffSettings.js';

/**
 * Describes what is wrong with a bank's `twoFactorAuth`, with the rule all
 * on/off settings share. Unset or null means off; any other value must be
 * `true` or `false`. A refused value is shown by its type only, so no text
 * from the config is echoed.
 * @param bankName - Bank name used in the message.
 * @param value - The configured value, if any.
 * @returns The problem, or false when the value is unset, null or a boolean.
 */
export default function twoFactorAuthProblem(bankName: string, value: unknown): string | false {
  return onOffProblem(bankName, 'twoFactorAuth', value);
}
