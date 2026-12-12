/**
 * TelegramApiClient — thin wrapper over Telegram Bot API HTTP endpoints.
 *
 * Owns ALL fetch() I/O for the Telegram channel. Holds `botToken` + `chatId`
 * as immutable construction state. Extracted from {@link TelegramNotifier}
 * (PR 5) to keep the notifier as a thin orchestrator that wires
 * formatting (TelegramFormatter) and HTML safety (TelegramHtml) with API
 * I/O (this module).
 *
 * Every method either resolves with the parsed result OR throws
 * {@link NetworkError}. No business logic, no formatting, no truncation.
 * Message text is sent as valid UTF-8, and a message whose HTML Telegram
 * cannot parse is re-sent once as plain text. A POST whose connection to
 * Telegram cannot be opened is sent again (see TelegramConnectRetry); if it
 * still cannot connect, the method rejects with fetch's own error.
 */

import { NetworkError } from '../../Errors/ErrorTypes.js';
import { getLogger } from '../../Logger/Index.js';
import {
  fail, type ITelegramApiResponse, type ITelegramConfig, type Procedure, succeed,
} from '../../Types/Index.js';
import fetchRetryingConnectFailures from './TelegramConnectRetry.js';
import telegramHtmlToText from './TelegramHtmlToText.js';

const TELEGRAM_API = 'https://api.telegram.org';
const SEND_ERROR = 'Telegram API error';
const BAD_REQUEST = 400;
/** Telegram's error text for a message whose HTML it cannot parse. */
const HTML_PARSE_ERROR = /can't parse entities/i;
const HTML_FALLBACK_WARNING = 'Telegram could not parse a message as HTML; re-sending it as plain text';
/** A surrogate without its partner, e.g. half an emoji left by a cut; Telegram rejects it. */
const LONE_SURROGATE = /[\uD800-\uDFFF]/gu;
const REPLACEMENT_CHARACTER = '\uFFFD';

/** Inline-keyboard button row used by Telegram's reply_markup. */
export type InlineKeyboard = { text: string; callback_data: string }[][];

/** Result of one getUpdates poll: the raw payload plus the computed next offset. */
export interface IPollResult {
  updates: ITelegramApiResponse;
  nextOffset: number;
}

/** Client for the subset of Telegram Bot API endpoints used by this app. */
export default class TelegramApiClient {
  /** Bot token issued by BotFather (immutable per-instance). */
  private readonly _botToken: string;

  /** Default chat id used by sendHtmlMessage when not overridden. */
  private readonly _chatId: string;

  /** Users who may answer in the chat besides a private chat's own user. */
  private readonly _allowedUserIds: NonNullable<ITelegramConfig['allowedUserIds']>;

  /**
   * Constructs a new client bound to a single bot+chat combination.
   *
   * @param botToken - Bot token from @BotFather.
   * @param chatId - Default chat id used by sendHtmlMessage when not overridden.
   * @param allowedUserIds - Telegram user ids that may answer in the chat.
   */
  constructor(
    botToken: string, chatId: string,
    allowedUserIds: NonNullable<ITelegramConfig['allowedUserIds']> = [],
  ) {
    this._botToken = botToken;
    this._chatId = chatId;
    this._allowedUserIds = allowedUserIds;
  }

  /**
   * Chat id this client targets.
   *
   * @returns The chat id passed at construction time.
   */
  public get chatId(): string { return this._chatId; }

  /**
   * Users who may answer in the chat besides a private chat's own user.
   *
   * @returns The allowlist passed at construction time.
   */
  public get allowedUserIds(): NonNullable<ITelegramConfig['allowedUserIds']> {
    return this._allowedUserIds;
  }

  /**
   * Sends an HTML-parsed message, optionally with an inline keyboard.
   *
   * When Telegram cannot parse the HTML, the message is re-sent once as the
   * plain text it would have shown, so it still arrives.
   *
   * @param text - HTML message text (caller must pre-truncate/pre-escape).
   * @param replyMarkup - Optional inline keyboard rows.
   * @returns Resolves when the message has been accepted by the Telegram API.
   * @throws NetworkError when the Telegram API rejects the request.
   */
  public async sendHtmlMessage(text: string, replyMarkup?: InlineKeyboard): Promise<void> {
    const htmlBody = { ...this.messageBody(text, replyMarkup), parse_mode: 'HTML' };
    const response = await this.post('sendMessage', htmlBody);
    if (response.ok) return;
    const respBody = await response.text();
    if (response.status !== BAD_REQUEST || !HTML_PARSE_ERROR.test(respBody)) {
      throw new NetworkError(`${SEND_ERROR} ${String(response.status)}: ${respBody}`);
    }
    await this.resendAsPlainText(text, replyMarkup);
  }

  /**
   * Registers the bot command list with Telegram.
   *
   * @param commands - Command list to register.
   * @returns Resolves when the command list has been registered with Telegram.
   * @throws NetworkError when setMyCommands rejects the request.
   */
  public async setMyCommands(
    commands: { command: string; description: string }[]
  ): Promise<void> {
    await this.postJson('setMyCommands', { commands }, 'setMyCommands failed');
  }

  /**
   * Fetches pending updates from Telegram starting at the given offset.
   *
   * @param offset - The update_id offset to pass to getUpdates.
   * @param timeoutSec - Long-poll timeout in seconds (Telegram-side).
   * @returns Procedure with updates and the next offset, or failure on HTTP error.
   */
  public async getUpdates(offset: number, timeoutSec: number): Promise<Procedure<IPollResult>> {
    const offsetQs = `offset=${String(offset)}`;
    const timeoutQs = `timeout=${String(timeoutSec)}`;
    const url = `${this.baseUrl()}/getUpdates?${offsetQs}&${timeoutQs}`;
    const response = await fetch(url);
    if (!response.ok) return fail(`getUpdates failed: ${String(response.status)}`);
    const data = await response.json() as ITelegramApiResponse;
    const last = data.result?.at(-1);
    const lastId = last ? last.update_id : offset - 1;
    return succeed({ updates: data, nextOffset: lastId + 1 });
  }

  /**
   * Fetches the latest update_id to use as a starting offset.
   *
   * @returns The next offset (latest update_id + 1), or 0 on failure.
   */
  public async getLatestOffset(): Promise<number> {
    const url = `${this.baseUrl()}/getUpdates?offset=-1`;
    const response = await fetch(url);
    if (!response.ok) return 0;
    const data = await response.json() as ITelegramApiResponse;
    const lastResult = data.result?.at(-1);
    return lastResult ? lastResult.update_id + 1 : 0;
  }

  /**
   * Confirms updates up to the given offset (best-effort, never throws).
   *
   * @param offset - The offset to confirm.
   * @returns Resolves when the best-effort acknowledgement completes.
   */
  public async confirmOffset(offset: number): Promise<void> {
    try {
      const url = `${this.baseUrl()}/getUpdates?offset=${String(offset)}&timeout=0`;
      await fetch(url);
    } catch {
      // Non-critical — getLatestOffset() will still work.
    }
  }

  /**
   * Looks up the file_path for a given file_id via getFile.
   *
   * @param fileId - The Telegram file_id.
   * @returns The file_path string, or false when unavailable.
   */
  public async getFilePath(fileId: string): Promise<string | false> {
    const fileResponse = await fetch(`${this.baseUrl()}/getFile?file_id=${fileId}`);
    if (!fileResponse.ok) return false;
    const fileData = await fileResponse.json() as {
      ok: boolean; result?: { file_path: string };
    };
    if (!fileData.ok || !fileData.result?.file_path) return false;
    return fileData.result.file_path;
  }

  /**
   * Downloads file content from the Telegram file storage.
   *
   * @param filePath - The Telegram file_path returned by {@link getFilePath}.
   * @returns Procedure with the binary Buffer, or failure on HTTP error.
   */
  public async downloadFile(filePath: string): Promise<Procedure<Buffer>> {
    const downloadUrl = `${TELEGRAM_API}/file/bot${this._botToken}/${filePath}`;
    const imageResponse = await fetch(downloadUrl);
    if (!imageResponse.ok) return fail(`Photo download failed: ${String(imageResponse.status)}`);
    const arrayBuffer = await imageResponse.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    return succeed(buffer);
  }

  /**
   * Builds the base URL for Telegram Bot API endpoints (`.../bot<token>`).
   *
   * @returns The base URL string used by every endpoint helper.
   */
  private baseUrl(): string {
    return `${TELEGRAM_API}/bot${this._botToken}`;
  }

  /**
   * Re-sends a message Telegram could not parse as HTML, as the plain text
   * the HTML would have shown.
   *
   * @param text - The HTML message text Telegram refused.
   * @param replyMarkup - Optional inline keyboard rows.
   * @returns Resolves when Telegram has accepted the plain-text message.
   * @throws NetworkError when Telegram rejects the plain-text message too.
   */
  private async resendAsPlainText(text: string, replyMarkup?: InlineKeyboard): Promise<void> {
    getLogger().warn(HTML_FALLBACK_WARNING, { event: 'telegram-html-fallback' });
    const plainText = telegramHtmlToText(text);
    const plainBody = this.messageBody(plainText, replyMarkup);
    await this.postJson('sendMessage', plainBody, SEND_ERROR);
  }

  /**
   * Builds a sendMessage body for the client's chat.
   *
   * Replaces any lone surrogate with U+FFFD, since Telegram rejects text
   * that is not valid UTF-8.
   *
   * @param text - Message text.
   * @param replyMarkup - Optional inline keyboard rows.
   * @returns JSON-serializable request body, without a parse mode.
   */
  private messageBody(text: string, replyMarkup?: InlineKeyboard): Record<string, unknown> {
    const wellFormed = text.replaceAll(LONE_SURROGATE, REPLACEMENT_CHARACTER);
    const body: Record<string, unknown> = { chat_id: this._chatId, text: wellFormed };
    if (replyMarkup) body.reply_markup = { inline_keyboard: replyMarkup };
    return body;
  }

  /**
   * Posts a JSON body to a Telegram endpoint, sending it again when the
   * connection cannot be opened.
   *
   * @param endpoint - Endpoint name (e.g., `sendMessage`).
   * @param body - JSON-serializable request body.
   * @returns The HTTP response, whatever its status.
   */
  private async post(endpoint: string, body: unknown): Promise<Response> {
    return await fetchRetryingConnectFailures(`${this.baseUrl()}/${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  /**
   * Posts a JSON body to a Telegram endpoint and throws on non-2xx responses.
   *
   * @param endpoint - Endpoint name (e.g., `sendMessage`).
   * @param body - JSON-serializable request body.
   * @param errorLabel - Prefix used in {@link NetworkError} messages on failure.
   * @returns Resolves when the request succeeds with a 2xx response.
   * @throws NetworkError when the response is not OK.
   */
  private async postJson(
    endpoint: string, body: unknown, errorLabel: string
  ): Promise<void> {
    const response = await this.post(endpoint, body);
    if (!response.ok) {
      const respBody = await response.text();
      throw new NetworkError(`${errorLabel} ${String(response.status)}: ${respBody}`);
    }
  }
}
