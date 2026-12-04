/**
 * Session-revocation store wiring: the store at `SESSION_REVOCATIONS_PATH` on
 * the real filesystem.
 */
import createNodeFileSystem from '../Storage/NodeFileSystem.js';
import SessionRevocationStore from './SessionRevocationStore.js';
import { resolveSessionRevocationsPath } from './SessionStorePaths.js';

/**
 * Opens the session-revocation store.
 * @returns The store at `SESSION_REVOCATIONS_PATH`.
 */
export default function openSessionRevocationStore(): SessionRevocationStore {
  return new SessionRevocationStore(createNodeFileSystem(), resolveSessionRevocationsPath());
}
