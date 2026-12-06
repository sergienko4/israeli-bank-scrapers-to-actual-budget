/**
 * Opens real durable session state over fresh stores in a test directory, for
 * route tests that wire handlers directly instead of building the portal.
 */
import { join } from 'node:path';

import SessionEpochStore from '../../src/Portal/SessionEpochStore.js';
import SessionRevocationStore from '../../src/Portal/SessionRevocationStore.js';
import SessionState from '../../src/Portal/SessionState.js';
import createNodeFileSystem from '../../src/Storage/NodeFileSystem.js';
import { isFail } from '../../src/Types/Index.js';

/** Session state plus direct access to the epoch store and its file. */
export interface ITestSessionState {
  state: SessionState;
  epoch: SessionEpochStore;
  epochPath: string;
}

/**
 * Creates initialised epoch and revocation stores under `dir` and binds them.
 * @param dir - Directory the store files are created in.
 * @returns The session state, its epoch store and the epoch file path.
 */
export default function openSessionState(dir: string): ITestSessionState {
  const fileSystem = createNodeFileSystem();
  const epochPath = join(dir, 'session-epoch.json');
  const epoch = new SessionEpochStore(fileSystem, epochPath);
  const revocations = new SessionRevocationStore(fileSystem, join(dir, 'session-revocations.json'));
  const now = Date.now();
  const created = epoch.initialize(now);
  if (isFail(created)) throw new Error(created.message);
  const listed = revocations.initialize(now);
  if (isFail(listed)) throw new Error(listed.message);
  return { state: new SessionState(revocations, epoch), epoch, epochPath };
}
