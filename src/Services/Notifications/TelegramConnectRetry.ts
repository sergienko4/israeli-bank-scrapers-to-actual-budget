/**
 * TelegramConnectRetry — sends a Bot API request again when the connection
 * to Telegram could not be opened.
 *
 * Only connect-phase failures are retried: a connect that was refused or
 * timed out, or a failed DNS lookup. Such a request never reached Telegram,
 * so sending it again cannot deliver a message twice. Any other failure,
 * such as a connection reset after the request was written, is rethrown
 * at once.
 */

import { getLogger } from '../../Logger/Index.js';

/** Waits before the second and the third try. */
const RETRY_DELAYS_MS: readonly number[] = [1000, 2000];
/** undici's code for a connect that did not finish in time. */
const CONNECT_TIMEOUT_CODE = 'UND_ERR_CONNECT_TIMEOUT';
/** System calls that fail before any request bytes are sent. */
const CONNECT_SYSCALLS = new Set(['connect', 'getaddrinfo']);
/** How many causes deep to look; also stops a cause chain that loops. */
const MAX_CAUSE_DEPTH = 4;
const RETRY_WARNING = 'Could not connect to Telegram; trying again';

/**
 * Tells whether a fetch failure means the request never reached the server.
 *
 * Looks through `cause` links, since fetch wraps the socket error in a
 * `TypeError('fetch failed')`. An AggregateError counts only when every
 * address it tried failed to connect.
 *
 * @param error - The value fetch rejected with, or one of its causes.
 * @param depth - How many causes deep this error is.
 * @returns True for a failed connect or DNS lookup.
 */
function isConnectFailure(error: unknown, depth = 0): boolean {
  if (!(error instanceof Error) || depth > MAX_CAUSE_DEPTH) return false;
  if (error instanceof AggregateError) {
    return error.errors.length > 0
      && error.errors.every((inner: unknown) => isConnectFailure(inner, depth + 1));
  }
  const failure: NodeJS.ErrnoException = error;
  if (failure.code === CONNECT_TIMEOUT_CODE) return true;
  if (CONNECT_SYSCALLS.has(failure.syscall ?? '')) return true;
  return isConnectFailure(error.cause, depth + 1);
}

/**
 * Fetches a URL, trying again when the connection could not be opened.
 *
 * Waits 1 s and then 2 s, for three tries in total, and warns before each
 * retry. Never logs the URL, since a Bot API URL carries the bot token.
 *
 * @param url - Request URL.
 * @param init - Request options; the body must be reusable, e.g. a string.
 * @param delaysMs - Waits before the remaining tries.
 * @returns The HTTP response, whatever its status.
 * @throws The fetch error when it is not a connect failure, or when the
 *   last try fails to connect too.
 */
export default async function fetchRetryingConnectFailures(
  url: string, init: RequestInit, delaysMs: readonly number[] = RETRY_DELAYS_MS,
): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (error: unknown) {
    if (delaysMs.length === 0 || !isConnectFailure(error)) throw error;
    const [delayMs, ...laterDelaysMs] = delaysMs;
    getLogger().warn(RETRY_WARNING, { event: 'telegram-connect-retry', retryInMs: delayMs });
    await new Promise((resolve) => { globalThis.setTimeout(resolve, delayMs); });
    return await fetchRetryingConnectFailures(url, init, laterDelaysMs);
  }
}
