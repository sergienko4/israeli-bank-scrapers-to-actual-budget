/**
 * App-token store wiring: the store at `APP_TOKENS_PATH` on the real
 * filesystem. Only the portal opens it; the importer never reads app tokens.
 */

import createNodeFileSystem from '../Storage/NodeFileSystem.js';
import resolveAppTokensPath from './AppTokenPath.js';
import { AppTokenStore, type IAppTokenStoreOptions } from './AppTokenStore.js';

/**
 * Opens the app-token store.
 * Opening it touches no file.
 * @param ttlDays - Lifetime, in days, of the refresh tokens it issues.
 * @param onFamilyRevoked - Told each family a revocation names, once it is saved.
 * @returns The store at `APP_TOKENS_PATH`.
 */
export default function openAppTokenStore(
  ttlDays: number, onFamilyRevoked?: IAppTokenStoreOptions['onFamilyRevoked'],
): AppTokenStore {
  const fileSystem = createNodeFileSystem();
  const filePath = resolveAppTokensPath();
  return new AppTokenStore(fileSystem, filePath, { ttlDays, onFamilyRevoked });
}
