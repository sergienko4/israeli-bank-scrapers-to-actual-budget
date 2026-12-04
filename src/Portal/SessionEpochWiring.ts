/**
 * Session-epoch store wiring: the store at `SESSION_EPOCH_PATH` on the real
 * filesystem.
 */
import createNodeFileSystem from '../Storage/NodeFileSystem.js';
import SessionEpochStore from './SessionEpochStore.js';
import { resolveSessionEpochPath } from './SessionStorePaths.js';

/**
 * Opens the session-epoch store.
 * @returns The store at `SESSION_EPOCH_PATH`.
 */
export default function openSessionEpochStore(): SessionEpochStore {
  return new SessionEpochStore(createNodeFileSystem(), resolveSessionEpochPath());
}
