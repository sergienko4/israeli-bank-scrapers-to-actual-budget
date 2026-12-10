/**
 * Points `actual.init.dataDir` inside ACTUAL_DATA_DIR before the Actual API
 * opens it. A configured directory outside that base is not used: the base
 * itself takes its place, with a warning, so the import keeps running.
 */

import { getLogger } from '../Logger/Index.js';
import { resolveDataDir } from '../Storage/PathContainment.js';
import type { IImporterConfig, Procedure } from '../Types/Index.js';
import { fail, isFail, succeed } from '../Types/Index.js';

const FALLBACK_WARNING =
  '⚠️  actual.init.dataDir is outside ACTUAL_DATA_DIR; using ACTUAL_DATA_DIR instead';
const BASE_UNUSABLE = 'ACTUAL_DATA_DIR cannot be resolved to a usable directory';

/**
 * Resolves the configured data directory, or the base when it escapes.
 * @param dataDir - The configured data directory; blank or absent means the base.
 * @returns The resolved directory inside the base.
 * @throws PathContainmentError when the base itself cannot be resolved.
 */
function containedOrBase(dataDir: string): string {
  try {
    return resolveDataDir(dataDir);
  } catch {
    const base = resolveDataDir();
    getLogger().warn(FALLBACK_WARNING);
    return base;
  }
}

/**
 * Resolves the data directory, failing only when the base is unusable.
 * @param dataDir - The configured data directory; blank or absent means the base.
 * @returns Procedure with the resolved directory, or a config-error failure.
 */
function resolveContained(dataDir: string): Procedure<string> {
  try {
    const resolved = containedOrBase(dataDir);
    return succeed(resolved);
  } catch {
    return fail(BASE_UNUSABLE, { status: 'config-error' });
  }
}

/**
 * Returns a copy of the config whose data directory lies inside ACTUAL_DATA_DIR.
 * @param config - The merged config; it is not modified.
 * @returns Procedure with the updated copy, or a config-error failure when
 * ACTUAL_DATA_DIR itself cannot be resolved.
 */
export default function applyContainedDataDir(
  config: IImporterConfig,
): Procedure<IImporterConfig> {
  const dataDir = resolveContained(config.actual.init.dataDir);
  if (isFail(dataDir)) return dataDir;
  const init = { ...config.actual.init, dataDir: dataDir.data };
  return succeed({ ...config, actual: { ...config.actual, init } });
}
