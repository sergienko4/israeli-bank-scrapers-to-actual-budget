/**
 * Portal entry composition: load config, bail out when disabled, otherwise
 * resolve runtime and start the server. Single boot site for the portal.
 */

import { ConfigLoader } from '../Config/ConfigLoader.js';
import { resolveConfigPath } from '../Config/ConfigPath.js';
import { portalBlockResults } from '../Config/Validators/PortalShape.js';
import { getLogger } from '../Logger/Index.js';
import type { IImporterConfig } from '../Types/Index.js';
import { isFail } from '../Types/Index.js';
import { errorMessage } from '../Utils/Index.js';
import { isPortalEnabled, portalBootBlocker, resolvePortalRuntime } from './PortalRuntime.js';
import { startPortal } from './PortalServer.js';

/**
 * Loads the config and refuses it when a portal setting cannot be read: an
 * on/off setting that is not `true` or `false`, a text setting that is not
 * text, or a Google allowed-emails list that is not a list of text. Runs
 * before `PORTAL_ENABLED` can override `enabled`, so a malformed value stops
 * the portal even when the environment turns it on.
 * @param configPath - Path of the config file.
 * @returns The config, or false after logging why the portal cannot start.
 */
function loadPortalConfig(configPath: string): IImporterConfig | false {
  const loaded = new ConfigLoader(configPath).loadRaw();
  if (isFail(loaded)) {
    getLogger().error(`Portal: cannot load config: ${loaded.message}`);
    return false;
  }
  const refusal = portalBlockResults(loaded.data.portal).at(0);
  if (refusal) {
    getLogger().error(`Portal: cannot start: ${refusal.message}`);
    return false;
  }
  return loaded.data;
}

/**
 * Boots the portal when enabled; logs and returns false otherwise. The config
 * path is resolved per call so a `PORTAL_CONFIG_PATH` set after import is honored
 * (matching `ConfigLoaderFactory`, which also resolves the path per call).
 * @returns True when the server started, false when disabled or on error.
 */
export default async function bootPortal(): Promise<boolean> {
  const configPath = process.env.PORTAL_CONFIG_PATH?.trim() || resolveConfigPath();
  const config = loadPortalConfig(configPath);
  if (config === false) return false;
  if (!isPortalEnabled(config)) { getLogger().info('🖥️  Config portal disabled'); return false; }
  try {
    const runtime = resolvePortalRuntime(config);
    const blocker = portalBootBlocker(runtime);
    if (blocker) { getLogger().error(`Portal: ${blocker}`); return false; }
    await startPortal(runtime, configPath);
    return true;
  } catch (error: unknown) {
    getLogger().error(`Portal failed to start: ${errorMessage(error)}`);
    return false;
  }
}
