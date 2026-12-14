/**
 * The rules for portal settings read as text: `host`, `sessionSecret` and
 * `passwordHash` must be text, and `google.allowedEmails` must be a list of
 * text. Unset or null takes the default. Shared by portal startup,
 * `--validate` and the portal's Validate preview and Save, so all refuse the
 * same values with the same message. A refused value is named by its kind
 * only, so no text from the config is echoed.
 */
import type { IPortalConfig } from '../../Types/Index.js';
import { portalOnOffResults } from './OnOffSettings.js';
import { fail, type IValidationResult } from './ValidationResult.js';
import { isJsonObject, valueKind } from './ValueKind.js';

/** The portal settings read as text. */
const TEXT_SETTINGS = ['host', 'sessionSecret', 'passwordHash'] as const;

/** The allowed-emails setting as its refusals name it. */
const ALLOWED_EMAILS = 'portal.google: "allowedEmails"';

/**
 * Builds a failing result for each text setting holding something other than text.
 * @param portal - The portal block, already known to be an object.
 * @returns One fail result per refused setting, in config order.
 */
function textSettingResults(portal: Record<string, unknown>): IValidationResult[] {
  return TEXT_SETTINGS.flatMap((key) => {
    const value = portal[key];
    if (value === undefined || value === null || typeof value === 'string') return [];
    return [fail(`portal.${key}`, `portal: "${key}" must be a string. Got: ${valueKind(value)}`)];
  });
}

/**
 * Describes what is wrong with the Google allowed-emails list. An entry is
 * named by its 1-based position.
 * @param emails - The configured list, possibly malformed.
 * @returns The problem, or false when the list is unset, null, or all text.
 */
function allowedEmailsProblem(emails: unknown): string | false {
  if (emails === undefined || emails === null) return false;
  if (!Array.isArray(emails)) {
    return `${ALLOWED_EMAILS} must be a list of email addresses. Got: ${valueKind(emails)}`;
  }
  const bad = emails.findIndex((email) => typeof email !== 'string');
  if (bad === -1) return false;
  const kind = valueKind(emails[bad]);
  return `${ALLOWED_EMAILS} entry ${String(bad + 1)} must be a string. Got: ${kind}`;
}

/**
 * Checks the Google allowed-emails list when the google block is an object.
 * @param portal - The portal block, already known to be an object.
 * @returns One fail result when the list is refused, else none.
 */
function allowedEmailsResults(portal: Record<string, unknown>): IValidationResult[] {
  const google = portal.google;
  if (!isJsonObject(google)) return [];
  const problem = allowedEmailsProblem(google.allowedEmails);
  return problem === false ? [] : [fail('portal.google.allowedEmails', problem)];
}

/**
 * Checks the portal settings read as text. A missing or malformed portal
 * block gives no result rather than an error.
 * @param portal - The portal block, if any.
 * @returns One fail result per refused setting, in config order.
 */
export function portalShapeResults(portal?: IPortalConfig): IValidationResult[] {
  if (!isJsonObject(portal)) return [];
  return [...textSettingResults(portal), ...allowedEmailsResults(portal)];
}

/**
 * Every reason the portal must refuse its block before reading it: refused
 * on/off settings, then refused text settings.
 * @param portal - The portal block, if any.
 * @returns One fail result per refused setting; none when the block can be read.
 */
export function portalBlockResults(portal?: IPortalConfig): IValidationResult[] {
  return [...portalOnOffResults(portal), ...portalShapeResults(portal)];
}
