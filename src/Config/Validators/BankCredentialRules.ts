/**
 * The rules for a bank's login fields: a set email, phone number or
 * card6Digits must be well formed, and every field the bank requires must be
 * set. Shared by importer startup and the offline checks, so both refuse the
 * same login settings with the same message. Messages never show a login
 * value.
 */
import type { IBankConfig } from '../../Types/Index.js';
import { isFail } from '../../Types/Index.js';
import normalisePhoneNumber from '../../Utils/PhoneNumberNormaliser.js';
import { CREDENTIAL_SPECS } from '../BankCredentialSpecs.js';

// Email format: non-empty local part, "@", domain, and a dotted TLD, no spaces.
const EMAIL_RE = /^[^\s@]+@[^\s@][^\s.@]*\.[^\s@]+$/;
const CARD6_RE = /^\d{6}$/;

/**
 * Tells whether a set login field is not a string in its format.
 * @param value - The configured value, if any.
 * @param format - The pattern a string value must match.
 * @returns True when the value is set but is not a matching string.
 */
function isMalformed(value: unknown, format: RegExp): boolean {
  if (!value) return false;
  return typeof value !== 'string' || !format.test(value);
}

/**
 * Reports whether a configured phone cannot be normalized for Israeli providers.
 * @param phoneNumber - Optional phone credential supplied by external configuration.
 * @returns True when a present value is not a supported Israeli phone number.
 */
function isInvalidPhoneNumber(phoneNumber: unknown): boolean {
  if (phoneNumber === undefined || phoneNumber === '') return false;
  if (typeof phoneNumber !== 'string') return true;
  const normalized = normalisePhoneNumber(phoneNumber);
  return isFail(normalized);
}

/**
 * Describes the first malformed login field: email, phone number, then card6Digits.
 * @param bankName - Bank key used in the message.
 * @param config - The bank's settings.
 * @returns The problem, or false when every set field is well formed.
 */
function formatProblem(bankName: string, config: IBankConfig): string | false {
  if (isMalformed(config.email, EMAIL_RE)) return `Invalid email format for ${bankName}.`;
  if (isInvalidPhoneNumber(config.phoneNumber)) {
    return `Invalid phone number format for ${bankName}. Expected an Israeli mobile number.`;
  }
  if (isMalformed(config.card6Digits, CARD6_RE)) {
    return `Invalid card6Digits format for ${bankName}: expected exactly 6 digits.`;
  }
  return false;
}

/**
 * Describes the login fields a known bank requires when any is missing.
 * @param bankName - Bank key, looked up in lower case.
 * @param config - The bank's settings.
 * @returns The problem naming every required field, or false when all are set
 *   or the bank is not known.
 */
function missingFieldProblem(bankName: string, config: IBankConfig): string | false {
  const key = bankName.toLowerCase();
  if (!Object.hasOwn(CREDENTIAL_SPECS, key)) return false;
  const spec = CREDENTIAL_SPECS[key];
  const missing = spec.required.filter(field => !config[field]);
  return missing.length > 0 ? `${spec.displayName} requires: ${spec.label}` : false;
}

/**
 * Describes the first problem with a bank's login fields: a malformed field
 * first, then a missing required one.
 * @param bankName - Bank key used in the message.
 * @param config - The bank's settings.
 * @returns The problem, or false when the login fields are valid.
 */
export default function bankCredentialProblem(
  bankName: string, config: IBankConfig
): string | false {
  const problem = formatProblem(bankName, config);
  if (problem !== false) return problem;
  return missingFieldProblem(bankName, config);
}
