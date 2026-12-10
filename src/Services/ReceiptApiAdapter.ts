/**
 * ReceiptApiAdapter — lazily connects to Actual Budget API for receipt imports.
 */

import { ConfigLoader } from '../Config/ConfigLoader.js';
import { resolveConfigPath } from '../Config/ConfigPath.js';
import { ConfigurationError } from '../Errors/ErrorTypes.js';
import { getLogger } from '../Logger/Index.js';
import quietInitOptions from '../Types/ActualInitOptions.js';
import type { IImporterConfig } from '../Types/Index.js';
import type { IReceiptActualApi } from './ReceiptImportHandler.js';

/**
 * Creates a connected IReceiptActualApi adapter.
 * @returns A connected Actual Budget API matching the receipt handler contract.
 */
export default async function createReceiptApi(): Promise<IReceiptActualApi> {
  const cfg = loadConfig();
  const apiModule = await import('@actual-app/api');
  const api = apiModule.default;
  getLogger().info('Connecting to Actual Budget for receipt import...');
  const initOptions = quietInitOptions({
    dataDir: cfg.actual.init.dataDir,
    serverURL: cfg.actual.init.serverURL,
    password: cfg.actual.init.password,
  });
  await api.init(initOptions);
  const budgetPw = cfg.actual.budget.password ?? undefined;
  await api.downloadBudget(cfg.actual.budget.syncId, { password: budgetPw });
  return adaptApi(api);
}

/**
 * Loads the importer configuration, with its data directory inside ACTUAL_DATA_DIR.
 * @returns The config data.
 */
function loadConfig(): IImporterConfig {
  const loader = new ConfigLoader(resolveConfigPath());
  const result = loader.loadRawWithContainedDataDir();
  if (!result.success) throw new ConfigurationError(result.message);
  return result.data;
}

/**
 * Adapts the Actual Budget API to the IReceiptActualApi interface.
 * The cast at the boundary is intentional — the Actual API shape matches.
 * @param rawApi - The initialized @actual-app/api default export.
 * @returns An adapter matching the receipt handler contract.
 */
function adaptApi(rawApi: unknown): IReceiptActualApi {
  return rawApi as IReceiptActualApi;
}
