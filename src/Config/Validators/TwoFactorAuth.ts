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
import type { Procedure } from '../../Types/Index.js';
import { fail, succeed } from '../../Types/Index.js';

/**
 * Describes what is wrong with a bank's `twoFactorAuth`. Unset or null
 * means off; any other value must be `true` or `false`. A refused value is
 * shown by its type only, so no text from the config is echoed.
 * @param bankName - Bank name used in the message.
 * @param value - The configured value, if any.
 * @returns The problem, or false when the value is unset, null or a boolean.
 */
export function twoFactorAuthProblem(bankName: string, value: unknown): string | false {
  if (value === undefined || value === null || typeof value === 'boolean') return false;
  return `${bankName}: "twoFactorAuth" must be true or false. Got: ${typeof value}`;
}

/**
 * Validates a bank's `twoFactorAuth` for the boot validators.
 * @param bankName - Bank name used in the message.
 * @param value - The configured value, if any.
 * @returns Procedure success when the value is unset, null or a boolean.
 */
export function validateTwoFactorAuth(
  bankName: string, value: unknown,
): Procedure<{ valid: true }> {
  const problem = twoFactorAuthProblem(bankName, value);
  return problem === false ? succeed({ valid: true as const }) : fail(problem);
}
