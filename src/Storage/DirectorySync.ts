/**
 * Directory flushing for durable publishes. Kept separate from the adapter so
 * the adapter stays within its file-size budget.
 */
import { closeSync, fsyncSync, openSync } from 'node:fs';

import type { Procedure } from '../Types/Procedure.js';
import { fail, succeed } from '../Types/ProcedureHelpers.js';
import { failed } from './FsFailure.js';

/**
 * Flushes a directory's entries so a completed rename is durable.
 * @param directoryPath - Directory to flush.
 * @returns Confirmation, or a failure carrying the errno in `status`.
 */
export default function syncDirectory(
  directoryPath: string,
): Procedure<{ readonly synced: true }> {
  let descriptor = -1;
  try {
    descriptor = openSync(directoryPath, 'r');
    fsyncSync(descriptor);
  } catch (error: unknown) {
    if (descriptor >= 0) closeQuietly(descriptor);
    return failed('sync', directoryPath, error);
  }
  const wasClosed = closeQuietly(descriptor);
  return wasClosed
    ? succeed({ synced: true as const })
    : fail(`Could not close ${directoryPath} after syncing it`, { status: 'EIO' });
}

/**
 * Releases a descriptor without letting a close failure escape.
 * @param descriptor - Descriptor to close.
 * @returns True when the descriptor was released.
 */
function closeQuietly(descriptor: number): boolean {
  try {
    closeSync(descriptor);
    return true;
  } catch {
    return false;
  }
}
