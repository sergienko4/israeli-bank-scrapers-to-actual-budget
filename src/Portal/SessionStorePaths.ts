/**
 * Paths for the durable session stores. Both processes that open them must
 * resolve the same file, so an override must be absolute.
 */
import { isAbsolute } from 'node:path';

import ConfigurationError from '../Errors/ConfigurationError.js';

const DEFAULT_EPOCH_PATH = '/app/data/session-epoch.json';
const DEFAULT_REVOCATIONS_PATH = '/app/data/session-revocations.json';

/**
 * Resolves an override or the default path.
 * @param value - Environment override, if any.
 * @param fallback - Default absolute path.
 * @param name - Environment variable name for the error message.
 * @returns The absolute path.
 * @throws ConfigurationError when the override is relative.
 */
function resolvePath(value: string, fallback: string, name: string): string {
  const override = value.trim();
  if (override.length === 0) return fallback;
  if (!isAbsolute(override)) {
    const message = `${name} must be an absolute path shared by the portal and importer`;
    throw new ConfigurationError(message);
  }
  return override;
}

/**
 * Resolves the session-epoch file path.
 * @returns The absolute path.
 */
export function resolveSessionEpochPath(): string {
  return resolvePath(process.env.SESSION_EPOCH_PATH ?? '', DEFAULT_EPOCH_PATH, 'SESSION_EPOCH_PATH');
}

/**
 * Resolves the session-revocations file path.
 * @returns The absolute path.
 */
export function resolveSessionRevocationsPath(): string {
  return resolvePath(
    process.env.SESSION_REVOCATIONS_PATH ?? '',
    DEFAULT_REVOCATIONS_PATH,
    'SESSION_REVOCATIONS_PATH',
  );
}
