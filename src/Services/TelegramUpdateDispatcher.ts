/**
 * TelegramUpdateDispatcher — class wrapper for the update-routing logic
 * used by {@link TelegramPoller}. Owns message classification, chat-id and
 * sender filtering, and dispatch fan-out (text vs photo vs callback).
 *
 * Extracted from {@link TelegramPoller} (PR 7) so the routing surface is
 * independently testable.
 */

import NetworkError from '../Errors/NetworkError.js';
import { getLogger } from '../Logger/Index.js';
import type {
  ITelegramApiResponse, ITelegramCallbackQuery, ITelegramMessageData,
  ITelegramUpdate, ITelegramUser, Procedure,
} from '../Types/Index.js';
import { succeed } from '../Types/Index.js';
import { errorMessage, mapInOrder } from '../Utils/Index.js';
import { type AllowedUserIds, isAuthorizedSender } from './Telegram/TelegramSenderPolicy.js';
import type TelegramPollHttp from './TelegramPollHttp.js';

/** Async callback invoked with the text body of an incoming message or callback_data. */
export type TextHandler = (
  text: string
) => Promise<Procedure<{ status: string }>>;

/** Async callback invoked with the file_id of an incoming photo (and optional caption). */
export type PhotoHandler = (
  fileId: string, caption?: string
) => Promise<Procedure<{ status: string }>>;

/** Reads the configured `allowedUserIds`; an empty list when none are set. */
export type AllowedUserIdsReader = () => AllowedUserIds;

/** Configuration the dispatcher needs to route + filter incoming updates. */
export interface IDispatcherConfig {
  chatId: string;
  startedAt: number;
  /**
   * Reads who may drive the bot; a private chat's own user always may. Called
   * on each batch's first sender check, so an edit applies from the next
   * batch. A read that throws counts as an empty list.
   */
  readAllowedUserIds?: AllowedUserIdsReader;
  onText: TextHandler;
  onPhoto?: PhotoHandler;
}

/** Result of one TelegramUpdateDispatcher.apply call. */
export interface IApplyResult {
  /** Next poll offset; absent when no updates were dispatched. */
  nextOffset?: number;
}

/** Routes Telegram updates to text / photo / callback handlers. */
export default class TelegramUpdateDispatcher {
  /** The allowlist of the batch being applied, read on its first sender check. */
  private _allowed: AllowedUserIds | null = null;

  /**
   * Creates a new TelegramUpdateDispatcher bound to one chat and handler set.
   *
   * @param http - HTTP client used to ack inline-keyboard callbacks.
   * @param config - Static dispatcher configuration (chat id, handlers, etc.).
   */
  constructor(
    private readonly http: TelegramPollHttp,
    private readonly config: IDispatcherConfig
  ) {}

  /**
   * Applies a batch of Telegram updates, returning the latest offset (one
   * past the last update_id) so the caller can advance its poll cursor.
   *
   * @param data - Parsed ITelegramApiResponse from a getUpdates call.
   * @returns Procedure with the next offset (omitted when no updates).
   */
  public async apply(
    data: ITelegramApiResponse
  ): Promise<Procedure<IApplyResult>> {
    if (!data.ok || !data.result?.length) {
      return succeed({});
    }
    this._allowed = null;
    const nextOffset = await this.processUpdatesSequentially(data.result);
    return succeed({ nextOffset });
  }

  /**
   * Iteratively processes updates in order, advancing the offset for each one.
   *
   * @param updates - The array of ITelegramUpdate objects to process.
   * @returns The offset to use for the next poll (one past the last update_id).
   */
  private async processUpdatesSequentially(
    updates: ITelegramUpdate[]
  ): Promise<number> {
    let nextOffset = 0;
    const offsets = mapInOrder(updates, update => this.processSingleUpdate(update));
    for await (const offset of offsets) nextOffset = offset;
    return nextOffset;
  }

  /**
   * Processes a single Telegram update: message and/or callback query.
   *
   * @param update - The ITelegramUpdate to process.
   * @returns The poll offset just past this update.
   */
  private async processSingleUpdate(update: ITelegramUpdate): Promise<number> {
    await this.dispatchMessage(update.message);
    await this.dispatchCallbackQuery(update.callback_query);
    return update.update_id + 1;
  }

  /**
   * Validates a message is from the expected chat and not stale (pre-start).
   *
   * @param message - The Telegram message data, or undefined.
   * @returns True if the message should be processed.
   */
  private isValidMessage(
    message: ITelegramMessageData | undefined
  ): message is ITelegramMessageData {
    if (!message?.text && !message?.photo?.length) return false;
    if (String(message.chat.id) !== this.config.chatId) return false;
    if (message.date < this.config.startedAt) return false;
    return true;
  }

  /**
   * Tells whether an update's sender may drive the bot. A refused update gets
   * no reply and is logged at debug without the sender's id.
   *
   * @param from - The update's sender, when Telegram names one.
   * @returns True when the sender may use the bot.
   */
  private mayDrive(from: ITelegramUser | undefined): boolean {
    const allowed = this.allowedUserIds();
    if (isAuthorizedSender({ chatId: this.config.chatId, from }, allowed)) return true;
    getLogger().debug('Telegram update ignored: its sender may not use the bot', {
      event: 'telegram-sender-denied',
    });
    return false;
  }

  /**
   * Reads the allowlist on this batch's first sender check and reuses it, so
   * a flood of messages costs one config read.
   *
   * @returns Who may drive the bot; empty when no one is listed.
   */
  private allowedUserIds(): AllowedUserIds {
    this._allowed ??= this.readAllowlist();
    return this._allowed;
  }

  /**
   * Reads the allowlist, failing closed: a read that throws leaves no one
   * listed, and the batch still moves past the updates it refuses.
   *
   * @returns The configured list; empty when none is set or it cannot be read.
   */
  private readAllowlist(): AllowedUserIds {
    try {
      return this.config.readAllowedUserIds?.() ?? [];
    } catch (error: unknown) {
      getLogger().warn(`allowedUserIds: read failed — ${errorMessage(error)}`);
      return [];
    }
  }

  /**
   * Dispatches a message update (text or photo) to the registered handler.
   *
   * @param message - The Telegram message data, or undefined.
   * @returns Procedure indicating the dispatch result.
   * @throws Error when a handler returns an unsuccessful Procedure.
   */
  private async dispatchMessage(
    message: ITelegramMessageData | undefined
  ): Promise<Procedure<{ status: string }>> {
    if (!this.isValidMessage(message)) return succeed({ status: 'skip-invalid' });
    if (!this.mayDrive(message.from)) return succeed({ status: 'skip-sender' });
    if (message.photo && this.config.onPhoto) {
      return await this.dispatchPhoto(message);
    }
    if (message.text) {
      const textResult = await this.config.onText(message.text);
      TelegramUpdateDispatcher.ensureSuccess(textResult);
    }
    return succeed({ status: 'text-dispatched' });
  }

  /**
   * Dispatches the largest photo in the message to the photo handler.
   *
   * @param message - The Telegram message containing a photo array.
   * @returns Procedure indicating the dispatch result.
   * @throws NetworkError when the photo handler returns an unsuccessful Procedure.
   */
  private async dispatchPhoto(
    message: ITelegramMessageData
  ): Promise<Procedure<{ status: string }>> {
    const onPhoto = this.config.onPhoto;
    if (!onPhoto) return succeed({ status: 'skip-no-handler' });
    const largest = message.photo?.at(-1);
    if (!largest) return succeed({ status: 'skip-no-photo' });
    const photoResult = await onPhoto(largest.file_id, message.caption);
    TelegramUpdateDispatcher.ensureSuccess(photoResult);
    return succeed({ status: 'photo-dispatched' });
  }

  /**
   * Acknowledges and dispatches an inline-keyboard callback query.
   *
   * @param query - The callback query from the update, or undefined.
   * @returns Procedure indicating the dispatch result.
   * @throws NetworkError when ACK or text handler returns an unsuccessful Procedure.
   */
  private async dispatchCallbackQuery(
    query: ITelegramCallbackQuery | undefined
  ): Promise<Procedure<{ status: string }>> {
    if (!query?.data) return succeed({ status: 'skip-no-callback' });
    if (String(query.message?.chat.id) !== this.config.chatId) {
      return succeed({ status: 'skip-wrong-chat' });
    }
    if (!this.mayDrive(query.from)) return succeed({ status: 'skip-sender' });
    const ackResult = await this.http.answerCallbackQuery(query.id);
    TelegramUpdateDispatcher.ensureSuccess(ackResult);
    const textResult = await this.config.onText(query.data);
    TelegramUpdateDispatcher.ensureSuccess(textResult);
    return succeed({ status: 'callback-dispatched' });
  }

  /**
   * Throws if a handler returned an unsuccessful Procedure so the outer
   * poll cycle applies backoff and the offset is NOT advanced (preventing
   * silent update loss). Tolerates legacy/test handlers that resolve to
   * undefined instead of a Procedure.
   *
   * @param result - The Procedure result from a handler (or undefined).
   * @returns Nothing — throws on unsuccessful Procedure.
   * @throws NetworkError when the result is a Procedure with success=false.
   */
  private static ensureSuccess(
    result: Procedure<{ status: string }> | undefined
  ): void {
    if (result === undefined) return;
    if (!result.success) {
      throw new NetworkError('Telegram handler returned unsuccessful Procedure');
    }
  }
}
