/**
 * Per-bank config validation: date settings, targets, login fields, and the
 * 2FA settings. The target and login-field rules are shared with the offline
 * checks, so `--validate` and the portal refuse the same banks with the same
 * messages.
 *
 * Extracted from {@link ./ConfigLoaderValidator.js} to keep each module within the
 * size budget; `validateBank` is re-exported from `ConfigLoaderValidator.js` so existing
 * importers keep their import paths unchanged. All functions return
 * Procedure<{ valid: true }> — succeed if OK, fail with an error message.
 */
import type { IBankConfig, Procedure } from '../Types/Index.js';
import { fail, isFail, succeed } from '../Types/Index.js';
import bankCredentialProblem from './Validators/BankCredentialRules.js';
import { validateBankDates } from './Validators/BankDateValidators.js';
import { firstBankSettingProblem } from './Validators/BankSettingsChecker.js';
import { readTargetList, targetProblem } from './Validators/BankTargetRules.js';
import { bankEntryProblem } from './Validators/ValidationResult.js';

/**
 * Validates all settings for a single bank entry.
 * @param bankName - The key used for this bank in the banks map.
 * @param config - The IBankConfig object to validate; external JSON, so it may not be an object.
 * @returns Procedure with valid: true on success, or failure message.
 */
export default function validateBank(
  bankName: string, config: IBankConfig
): Procedure<{ valid: true }> {
  const entryProblem = bankEntryProblem(bankName, config);
  if (entryProblem !== false) return fail(entryProblem);
  const dateResult = validateBankDates(bankName, config);
  if (isFail(dateResult)) return dateResult;
  const targetsResult = validateTargets(bankName, config.targets);
  if (isFail(targetsResult)) return targetsResult;
  const credentialProblem = bankCredentialProblem(bankName, config);
  if (credentialProblem !== false) return fail(credentialProblem);
  const settingProblem = firstBankSettingProblem(bankName, config);
  return settingProblem === false ? succeed({ valid: true as const }) : fail(settingProblem);
}

/**
 * Validates that at least one target is configured and each target is valid.
 * @param bankName - Bank name used in error messages.
 * @param targets - The bank's targets setting; external JSON, so it may not be a list.
 * @returns Procedure with valid: true on success, or the first target's failure message.
 */
function validateTargets(bankName: string, targets: unknown): Procedure<{ valid: true }> {
  const list = readTargetList(bankName, targets);
  if (isFail(list)) return list;
  for (const [idx, target] of list.data.entries()) {
    const problem = targetProblem(bankName, target, idx);
    if (problem !== false) return fail(problem);
  }
  return succeed({ valid: true as const });
}
