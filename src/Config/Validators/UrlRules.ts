/**
 * The rule for the URLs the importer connects to: the Actual server URL and
 * the webhook URL. Each must be set, must be text, and must start with
 * http:// or https://. Shared by importer startup, `--validate` and the
 * portal, so all refuse the same values with the same message. A refused URL
 * is never shown, because it can hold a user name and password.
 */
import { valueKind } from './ValueKind.js';

/** One URL setting: where it sits in the config and its refusals. */
interface IUrlRule {
  /** Refusal when the setting is unset or empty. */
  readonly missing: string;
  /** Dotted path of the setting's block, used when the value is not text. */
  readonly scope: string;
  /** The setting's key in that block. */
  readonly key: string;
  /** Refusal when the text does not start with http:// or https://. */
  readonly badPrefix: string;
}

/** The rule for `actual.init.serverURL`. */
const SERVER_URL_RULE: IUrlRule = {
  missing: 'ACTUAL_SERVER_URL is required (set via environment variable or config.json)',
  scope: 'actual.init',
  key: 'serverURL',
  badPrefix: 'Invalid serverURL format. Must start with http:// or https://',
};

/** The rule for `notifications.webhook.url`. */
const WEBHOOK_URL_RULE: IUrlRule = {
  missing: 'Webhook url is required when webhook notifications are configured',
  scope: 'notifications.webhook',
  key: 'url',
  badPrefix: 'Invalid webhook url format. Must start with http:// or https://',
};

/**
 * Describes what is wrong with a URL setting.
 * @param rule - The setting's rule.
 * @param url - The configured value, possibly malformed.
 * @returns The problem, or false when the URL starts with http:// or https://.
 */
function urlProblem(rule: IUrlRule, url: unknown): string | false {
  if (url === undefined || url === null || url === '') return rule.missing;
  if (typeof url !== 'string') {
    return `${rule.scope}: "${rule.key}" must be a string. Got: ${valueKind(url)}`;
  }
  if (url.startsWith('http://') || url.startsWith('https://')) return false;
  return rule.badPrefix;
}

/**
 * Describes what is wrong with the Actual server URL.
 * @param url - The configured `actual.init.serverURL`.
 * @returns The problem, or false when the URL is valid.
 */
export function serverUrlProblem(url: unknown): string | false {
  return urlProblem(SERVER_URL_RULE, url);
}

/**
 * Describes what is wrong with the webhook URL.
 * @param url - The configured `notifications.webhook.url`.
 * @returns The problem, or false when the URL is valid.
 */
export function webhookUrlProblem(url: unknown): string | false {
  return urlProblem(WEBHOOK_URL_RULE, url);
}
