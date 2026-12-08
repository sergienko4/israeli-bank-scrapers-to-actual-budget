/**
 * TelegramPollHttp — class wrapper for the long-poll HTTP surface used by
 * {@link TelegramPoller}. Each method maps to one Telegram Bot API endpoint
 * and keeps the bot token isolated from the orchestrator.
 *
 * Extracted from {@link TelegramPoller} (PR 7) so the network surface is
 * independently testable.
 */

import { getLogger } from '../Logger/Index.js';
import type { ITelegramApiResponse, Procedure } from '../Types/Index.js';
import { succeed } from '../Types/Index.js';
import { errorMessage } from '../Utils/Index.js';

const TELEGRAM_API = 'https://api.telegram.org';
const POLL_TIMEOUT = 30;
const BEST_EFFORT_TIMEOUT_MS = 10_000;

/** Result of a single poll() call — see TelegramPollHttp.poll. */
export type PollOutcome =
  | { kind: 'data'; data: ITelegramApiResponse }
  | { kind: 'http-error'; statusCode: number }
  | { kind: 'aborted' };

/**
 * Issues a fetch with a bounded timeout so best-effort calls cannot hang.
 *
 * @param url - URL to fetch.
 * @param init - Optional fetch init (method, headers, body).
 * @returns The Response from fetch (timer-bounded).
 */
async function fetchWithTimeout(
  url: string, init?: RequestInit
): Promise<Response> {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(
    () => { controller.abort(); }, BEST_EFFORT_TIMEOUT_MS,
  );
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    globalThis.clearTimeout(timer);
  }
}

/** Wraps the Telegram Bot API getUpdates, answerCallbackQuery and sendMessage endpoints. */
export default class TelegramPollHttp {
  /**
   * Creates a new TelegramPollHttp bound to a single bot token.
   *
   * @param botToken - The Telegram Bot API token.
   */
  constructor(private readonly botToken: string) {}

  /**
   * Executes one long-poll HTTP request against getUpdates.
   *
   * @param offset - The update_id offset to fetch from.
   * @param signal - AbortSignal that allows the caller to cancel the request.
   * @returns Outcome describing the data, HTTP error, or abort.
   * @throws Error when fetch rejects for non-abort reasons (caller wraps).
   */
  public async poll(offset: number, signal: AbortSignal): Promise<PollOutcome> {
    try {
      const url = this.buildPollUrl(offset);
      const response = await fetch(url, { signal });
      if (!response.ok) {
        return { kind: 'http-error', statusCode: response.status };
      }
      const data = await response.json() as ITelegramApiResponse;
      return { kind: 'data', data };
    } catch (error: unknown) {
      if (error instanceof Error && error.name === 'AbortError') {
        return { kind: 'aborted' };
      }
      throw error;
    }
  }

  /**
   * Calls getUpdates with offset=-1 to discover the most recent update_id
   * and returns the next offset so the poller skips stale messages.
   *
   * @returns Procedure with the next offset (0 when no prior updates exist).
   */
  public async getInitialOffset(): Promise<Procedure<{ offset: number }>> {
    try {
      const url = `${TELEGRAM_API}/bot${this.botToken}/getUpdates?offset=-1`;
      const response = await fetchWithTimeout(url);
      if (!response.ok) return succeed({ offset: 0 });
      const data = await response.json() as ITelegramApiResponse;
      const lastUpdate = data.ok ? data.result?.at(-1) : undefined;
      return succeed({ offset: lastUpdate ? lastUpdate.update_id + 1 : 0 });
    } catch (error: unknown) {
      getLogger().debug(`getInitialOffset best-effort: ${errorMessage(error)}`);
      return succeed({ offset: 0 });
    }
  }

  /**
   * Sends a best-effort getUpdates call with timeout=0 to acknowledge all
   * processed updates up to the given offset.
   *
   * @param offset - The offset to acknowledge with Telegram.
   * @returns Procedure with status 'flushed' on 2xx or 'flush-failed-best-effort' otherwise.
   */
  public async flushOffset(offset: number): Promise<Procedure<{ status: string }>> {
    try {
      const url = `${TELEGRAM_API}/bot${this.botToken}/getUpdates` +
        `?offset=${String(offset)}&timeout=0`;
      const response = await fetchWithTimeout(url);
      return succeed({
        status: response.ok ? 'flushed' : 'flush-failed-best-effort',
      });
    } catch (error: unknown) {
      getLogger().debug(`flushOffset best-effort: ${errorMessage(error)}`);
      return succeed({ status: 'flush-failed-best-effort' });
    }
  }

  /**
   * Acknowledges an inline-keyboard callback query so Telegram removes the
   * spinner from the button. Errors are swallowed (best-effort).
   *
   * @param queryId - The callback_query_id to acknowledge.
   * @returns Procedure with status 'acked' on 2xx or 'ack-failed-best-effort' otherwise.
   */
  public async answerCallbackQuery(
    queryId: string
  ): Promise<Procedure<{ status: string }>> {
    const isAcked = await this.postBestEffort(
      'answerCallbackQuery', { callback_query_id: queryId },
    );
    return succeed({ status: isAcked ? 'acked' : 'ack-failed-best-effort' });
  }

  /**
   * Sends a plain-text message to a chat. Errors are swallowed (best-effort).
   *
   * @param chatId - The chat to send to.
   * @param text - The message, sent as plain text.
   * @returns Procedure with status 'sent' on 2xx or 'send-failed-best-effort' otherwise.
   */
  public async sendMessage(
    chatId: string, text: string
  ): Promise<Procedure<{ status: string }>> {
    const isSent = await this.postBestEffort('sendMessage', { chat_id: chatId, text });
    return succeed({ status: isSent ? 'sent' : 'send-failed-best-effort' });
  }

  /**
   * POSTs a JSON body to a Bot API method, logging any error at debug.
   *
   * @param method - The Bot API method to call.
   * @param payload - The method's parameters.
   * @returns True on a 2xx response; false on any other status or an error.
   */
  private async postBestEffort(
    method: string, payload: Record<string, string>
  ): Promise<boolean> {
    try {
      const url = `${TELEGRAM_API}/bot${this.botToken}/${method}`;
      const response = await fetchWithTimeout(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return response.ok;
    } catch (error: unknown) {
      getLogger().debug(`${method} best-effort: ${errorMessage(error)}`);
      return false;
    }
  }

  /**
   * Builds the long-poll URL for getUpdates with the configured timeout.
   *
   * @param offset - The update_id offset to pass to getUpdates.
   * @returns The fully-qualified getUpdates URL.
   */
  private buildPollUrl(offset: number): string {
    return `${TELEGRAM_API}/bot${this.botToken}/getUpdates` +
      `?offset=${String(offset)}&timeout=${String(POLL_TIMEOUT)}`;
  }
}
