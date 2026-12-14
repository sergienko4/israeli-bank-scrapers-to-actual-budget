/**
 * Malformed portal settings shared by the portal gate tests: one case per
 * setting the portal reads as text or as a list of text, with the message
 * every gate gives for it.
 */
import type { IPortalConfig } from '../../src/Types/Index.js';

/** One malformed portal setting: its dotted path under `portal`, the value, and the refusal. */
export interface IPortalShapeCase {
  readonly path: string;
  readonly value: unknown;
  readonly check: string;
  readonly message: string;
}

const EMAILS = 'portal.google: "allowedEmails"';

export const PORTAL_SHAPE_CASES: readonly IPortalShapeCase[] = [
  { path: 'host', value: 5, check: 'portal.host', message: 'portal: "host" must be a string. Got: number' },
  {
    path: 'sessionSecret', value: 5, check: 'portal.sessionSecret',
    message: 'portal: "sessionSecret" must be a string. Got: number',
  },
  {
    path: 'passwordHash', value: 5, check: 'portal.passwordHash',
    message: 'portal: "passwordHash" must be a string. Got: number',
  },
  {
    path: 'google.allowedEmails', value: 'x', check: 'portal.google.allowedEmails',
    message: `${EMAILS} must be a list of email addresses. Got: string`,
  },
  {
    path: 'google.allowedEmails', value: [5], check: 'portal.google.allowedEmails',
    message: `${EMAILS} entry 1 must be a string. Got: number`,
  },
  {
    path: 'google.allowedEmails', value: ['a@b.co', 5], check: 'portal.google.allowedEmails',
    message: `${EMAILS} entry 2 must be a string. Got: number`,
  },
];

/**
 * Copies a portal block and puts a value at one dotted path in it.
 * @param portal - The portal block to copy.
 * @param path - Dotted path of the setting, such as `google.allowedEmails`.
 * @param value - The value to put there.
 * @returns The changed copy.
 */
export function portalWith(portal: IPortalConfig, path: string, value: unknown): IPortalConfig {
  const copy = structuredClone(portal) as unknown as Record<string, unknown>;
  const parts = path.split('.');
  const last = parts.pop() as string;
  const parent = parts.reduce<Record<string, unknown>>(
    (node, part) => node[part] as Record<string, unknown>, copy,
  );
  parent[last] = structuredClone(value);
  return copy as unknown as IPortalConfig;
}
