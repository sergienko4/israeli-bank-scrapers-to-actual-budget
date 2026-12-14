/**
 * The bank settings whose rule importer startup and the offline checks
 * share. Both read the same rule list, so both refuse the same values with
 * the same message, which lets the portal show a refusal once.
 */
import type { IBankConfig } from '../../Types/Index.js';
import twoFactorAuthProblem from './TwoFactorAuth.js';
import { twoFactorTimeoutProblem } from './TwoFactorTimeout.js';
import { fail, type IValidationResult, pass } from './ValidationResult.js';

/** A bank setting checked with the same rule the boot validator uses. */
interface ISettingRule {
  readonly key: 'twoFactorTimeout' | 'twoFactorAuth';
  readonly problem: (bankName: string, value: unknown) => string | false;
}

/** The bank settings whose rule is shared with the boot validator, in boot order. */
const SETTING_RULES: readonly ISettingRule[] = [
  { key: 'twoFactorTimeout', problem: twoFactorTimeoutProblem },
  { key: 'twoFactorAuth', problem: twoFactorAuthProblem },
];

/**
 * Builds a setting's result when the setting is present, with the same
 * message the boot validator gives.
 * @param name - Bank key used in result messages.
 * @param cfg - The IBankConfig whose setting to check.
 * @param rule - The setting and its shared rule.
 * @returns One pass or fail result, or none when the setting is unset or null.
 */
function checkBankSetting(
  name: string, cfg: IBankConfig, rule: ISettingRule,
): IValidationResult[] {
  const value: unknown = cfg[rule.key];
  if (value === undefined || value === null) return [];
  const tag = `bank.${name}.${rule.key}`;
  const problem = rule.problem(name, value);
  if (problem === false) return [pass(tag, `${name}: ${rule.key} valid`)];
  return [fail(tag, problem)];
}

/**
 * Finds the first refused shared-rule setting, in boot order, for importer
 * startup, which stops at the first refusal.
 * @param name - Bank key used in the message.
 * @param cfg - The IBankConfig whose settings to check.
 * @returns The first problem, or false when every setting is unset, null or allowed.
 */
export function firstBankSettingProblem(name: string, cfg: IBankConfig): string | false {
  for (const rule of SETTING_RULES) {
    const problem = rule.problem(name, cfg[rule.key]);
    if (problem !== false) return problem;
  }
  return false;
}

/**
 * Checks one bank's shared-rule settings. Unlike the boot validator, which
 * stops at the first refusal, this reports every setting that is present.
 * @param name - Bank key used in result messages.
 * @param cfg - The IBankConfig whose settings to check.
 * @returns One result per present setting, in boot order.
 */
export default function checkBankSettings(name: string, cfg: IBankConfig): IValidationResult[] {
  return SETTING_RULES.flatMap(rule => checkBankSetting(name, cfg, rule));
}
