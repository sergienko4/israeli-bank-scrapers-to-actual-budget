/**
 * Per-test durable session stores. The unit-test setup gives each test file one
 * pair of store files; a test that moves the epoch (for example into the
 * future) points the stores into its own directory so the move cannot reach a
 * later test.
 */
import { join } from 'node:path';

/**
 * Restores one environment variable to a saved value.
 * @param name - Variable name.
 * @param value - Saved value, or undefined when it was unset.
 */
function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/**
 * Points the session epoch and revocation stores at files inside `dir`.
 * Call before the portal is built.
 * @param dir - Directory owned by the test.
 * @returns A function that restores the previous store paths.
 */
export default function isolateSessionStores(dir: string): () => void {
  const epoch = process.env.SESSION_EPOCH_PATH;
  const revocations = process.env.SESSION_REVOCATIONS_PATH;
  process.env.SESSION_EPOCH_PATH = join(dir, 'session-epoch.json');
  process.env.SESSION_REVOCATIONS_PATH = join(dir, 'session-revocations.json');
  return () => {
    restoreEnv('SESSION_EPOCH_PATH', epoch);
    restoreEnv('SESSION_REVOCATIONS_PATH', revocations);
  };
}
