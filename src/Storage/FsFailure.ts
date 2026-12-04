/**
 * Filesystem errno extraction and failure shaping. Kept out of the adapter so
 * the adapter stays within its file-size budget.
 */
import type { IProcedureFailure } from '../Types/Procedure.js';
import { fail } from '../Types/ProcedureHelpers.js';

/**
 * Extracts the errno from a thrown filesystem error.
 * @param error - Value thrown by a `node:fs` call.
 * @returns The errno string, or a generic label when there is none.
 */
export function errnoOf(error: unknown): string {
  if (!(error instanceof Error) || !('code' in error)) return 'EUNKNOWN';
  const { code } = error;
  return typeof code === 'string' ? code : 'EUNKNOWN';
}

/**
 * Converts a thrown filesystem error into a typed failure.
 * @param action - What was being attempted, for the operator-facing message.
 * @param subject - Path or descriptor involved, which is not itself a secret.
 * @param error - Value thrown by the `node:fs` call.
 * @returns A failure carrying the errno in `status`.
 */
export function failed(
  action: string, subject: string, error: unknown,
): IProcedureFailure {
  const code = errnoOf(error);
  return fail(`Could not ${action} ${subject}: ${code}`, { status: code });
}
