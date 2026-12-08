/**
 * TelegramPoller — long-poll lifecycle shell.
 *
 * Thin shell around {@link TelegramPollHttp} (HTTP),
 * {@link TelegramUpdateDispatcher} (update routing), and
 * {@link TelegramPollRun} (one run's liveness, error policy and cancellation).
 *
 * A run is superseded when a newer start() or stopAndFlush() replaces it. The
 * /scan import does exactly that while its handler is still running, so the
 * superseded run's cycle settles after the next run has started. It still
 * dispatches the updates it fetched, but it never moves the shared poll offset
 * and never retries: it ends and logs the outcome at debug.
 *
 * The dispatcher it builds serves only the configured chat, and there only
 * the senders the Telegram sender policy allows. Each batch reads the
 * allowlist afresh, so removing a user takes effect without a restart.
 *
 * A failing handler is not a poll error. The dispatcher stops at the failed
 * update, the loop waits (5 s, then 10 s) and fetches it again, and the third
 * failure skips it. Only failed polls count toward the run's error limit.
 */

import { getLogger } from '../Logger/Index.js';
import type { Procedure } from '../Types/Index.js';
import { succeed } from '../Types/Index.js';
import { errorMessage, repeatWhile } from '../Utils/Index.js';
import TelegramPollHttp, { type PollOutcome } from './TelegramPollHttp.js';
import type { IRecoveryDecision } from './TelegramPollRecovery.js';
import TelegramPollRun from './TelegramPollRun.js';
import TelegramUpdateDispatcher, {
  type AllowedUserIdsReader, type IApplyResult,
  type PhotoHandler, type TextHandler,
} from './TelegramUpdateDispatcher.js';

/** Backoff meaning the next poll cycle starts at once. */
const NO_BACKOFF_MS = 0;

/**
 * Describes how a poll settled, for the superseded-run debug line.
 *
 * @param outcome - The settled poll outcome.
 * @returns `data`, `aborted` or `http-<status>`.
 */
function describeOutcome(outcome: PollOutcome): string {
  if (outcome.kind === 'http-error') return `http-${String(outcome.statusCode)}`;
  return outcome.kind;
}

/**
 * Applies a recovery decision: ends the run on fatal or circuit-breaker
 * outcomes, or hands a retry's backoff to the poll loop to wait out.
 *
 * @param run - The run the decision belongs to.
 * @param decision - The classified decision from the run's recovery policy.
 * @returns The retry backoff in milliseconds, or zero once the run is ending.
 */
function backoffFor(run: TelegramPollRun, decision: IRecoveryDecision): number {
  if (decision.outcome === 'retry') return decision.sleepMs;
  run.end();
  return NO_BACKOFF_MS;
}

/**
 * Hands the wait before a failed update's next try to the poll loop, warning
 * that it will be tried again.
 *
 * @param applied - The dispatched batch, carrying the retry it asked for, if any.
 * @returns The wait in milliseconds, or zero when nothing is to be retried.
 */
function backoffForRetry(applied: IApplyResult): number {
  const { retry } = applied;
  if (!retry) return NO_BACKOFF_MS;
  const seconds = String(retry.afterMs / 1000);
  getLogger().warn(`⚠️  Telegram ${retry.detail} — retrying in ${seconds}s`);
  return retry.afterMs;
}

/**
 * Ends a superseded run's cycle without classifying or retrying it: the run
 * that replaced it owns error handling from here on.
 *
 * @param detail - How the superseded run's last cycle settled.
 * @returns Zero, so the ended run's loop exits without a backoff.
 */
function endSupersededCycle(detail: string): number {
  getLogger().debug(`Telegram poll: superseded run ended (${detail})`);
  return NO_BACKOFF_MS;
}

/** The bot to poll as, the chat it serves and who may drive it there. */
export interface IPollerIdentity {
  readonly botToken: string;
  readonly chatId: string;
  /** Reads `allowedUserIds` for each batch that checks a sender. */
  readonly readAllowedUserIds?: AllowedUserIdsReader;
}

/** Long-polls the Telegram Bot API for updates and dispatches them to a handler. */
export default class TelegramPoller {
  private readonly _http: TelegramPollHttp;
  private readonly _chatId: string;
  private readonly _readAllowedUserIds?: AllowedUserIdsReader;
  private _offset = 0;
  private _run: TelegramPollRun | null = null;
  private _onPhoto?: PhotoHandler;

  /**
   * Creates a TelegramPoller for the given bot and chat.
   *
   * @param identity - Bot token, the chat to serve and who may drive the bot there.
   * @param onMessage - Async callback for text messages and callback data.
   */
  constructor(
    identity: IPollerIdentity,
    private readonly onMessage: TextHandler
  ) {
    this._http = new TelegramPollHttp(identity.botToken);
    this._chatId = identity.chatId;
    this._readAllowedUserIds = identity.readAllowedUserIds;
  }

  /**
   * Sets an optional photo handler for receipt import.
   *
   * @param handler - Callback invoked with file_id (and optional caption) on photo.
   * @returns Nothing — this is a side-effecting setter.
   */
  public setPhotoHandler(handler: PhotoHandler): void {
    this._onPhoto = handler;
  }

  /**
   * Starts the long-poll loop, blocking until stop() is called.
   * Clears any old pending messages before entering the loop. Supersedes a
   * run that is still in progress.
   *
   * @returns Procedure indicating the poll loop has ended.
   */
  public async start(): Promise<Procedure<{ status: string }>> {
    this._run?.end();
    const run = new TelegramPollRun();
    this._run = run;
    await this.clearOldMessages(run);
    if (!this.isCurrent(run)) return succeed({ status: 'superseded' });
    getLogger().info('🤖 Telegram command listener started');
    return await this.pollLoop(run);
  }

  /**
   * Stops the poll loop and aborts any in-flight HTTP request.
   *
   * @returns Procedure indicating the poller was stopped.
   */
  public stop(): Procedure<{ status: string }> {
    this._run?.stop();
    return succeed({ status: 'stopped' });
  }

  /**
   * Stops the poller and confirms all processed updates with Telegram so a
   * future getUpdates does not replay them.
   *
   * @returns Procedure indicating the flush status.
   */
  public async stopAndFlush(): Promise<Procedure<{ status: string }>> {
    this.stop();
    this._run = null;
    if (this._offset === 0) return succeed({ status: 'nothing-to-flush' });
    return await this._http.flushOffset(this._offset);
  }

  /**
   * Whether the run is still the poller's current run, not superseded.
   *
   * @param run - The run to check.
   * @returns True when no newer start() or stopAndFlush() has replaced it.
   */
  private isCurrent(run: TelegramPollRun): boolean {
    return this._run === run;
  }

  /**
   * Runs poll cycles one at a time until the run ends, backing off
   * (interruptibly) after a failed cycle while the run is still active.
   *
   * @param run - The run this loop belongs to.
   * @returns Procedure indicating the loop has ended.
   */
  private async pollLoop(run: TelegramPollRun): Promise<Procedure<{ status: string }>> {
    const backoffs = repeatWhile(() => run.isActive, () => this.runOnePollCycle(run));
    for await (const backoffMs of backoffs) {
      if (backoffMs > NO_BACKOFF_MS && run.isActive) await run.sleep(backoffMs);
    }
    return succeed({ status: 'stopped' });
  }

  /**
   * Executes one poll cycle: HTTP request + dispatch + error classification.
   *
   * @param run - The run this cycle belongs to.
   * @returns Milliseconds to back off before the next cycle, or zero for none.
   */
  private async runOnePollCycle(run: TelegramPollRun): Promise<number> {
    try {
      const outcome = await run.poll((signal) => this._http.poll(this._offset, signal));
      if (outcome.kind === 'data') return await this.dispatchUpdates(run, outcome);
      return this.settleCycle(run, outcome);
    } catch (error: unknown) {
      if (!this.isCurrent(run)) return endSupersededCycle(`error: ${errorMessage(error)}`);
      const decision = run.recovery.onException(error);
      return backoffFor(run, decision);
    }
  }

  /**
   * Classifies a poll that brought no updates; a superseded run just ends.
   *
   * @param run - The run the poll belongs to.
   * @param outcome - The settled HTTP-error or aborted poll.
   * @returns Milliseconds to back off before the next cycle, or zero for none.
   */
  private settleCycle(
    run: TelegramPollRun, outcome: Exclude<PollOutcome, { kind: 'data' }>
  ): number {
    if (!this.isCurrent(run)) {
      const detail = describeOutcome(outcome);
      return endSupersededCycle(detail);
    }
    if (outcome.kind === 'aborted') return NO_BACKOFF_MS;
    const code = String(outcome.statusCode);
    const decision = run.recovery.onHttpError(code);
    return backoffFor(run, decision);
  }

  /**
   * Dispatches the returned updates and moves the poll offset past those
   * handled or skipped. The poll itself succeeded, so the run's error count
   * resets even when a handler failed.
   *
   * @param run - The run that fetched the updates.
   * @param outcome - The data outcome from a successful poll.
   * @returns Milliseconds to wait before the next cycle, or zero for none.
   */
  private async dispatchUpdates(
    run: TelegramPollRun, outcome: PollOutcome & { kind: 'data' }
  ): Promise<number> {
    const dispatcher = this.buildDispatcher(run);
    const result = await dispatcher.apply(outcome.data);
    const applied: IApplyResult = result.success ? result.data : {};
    if (!this.isCurrent(run)) {
      const detail = applied.retry?.detail ?? describeOutcome(outcome);
      return endSupersededCycle(detail);
    }
    run.recovery.reset();
    if (applied.nextOffset !== undefined) this.recordOffset(run, applied.nextOffset);
    return backoffForRetry(applied);
  }

  /**
   * Builds a dispatcher bound to the current handler set.
   *
   * @param run - The run whose start time filters out older messages and
   *   whose retry counts carry over between batches.
   * @returns A new TelegramUpdateDispatcher instance.
   */
  private buildDispatcher(run: TelegramPollRun): TelegramUpdateDispatcher {
    return new TelegramUpdateDispatcher(this._http, {
      chatId: this._chatId,
      readAllowedUserIds: this._readAllowedUserIds,
      startedAt: run.startedAt,
      attempts: run.attempts,
      onText: this.onMessage,
      onPhoto: this._onPhoto,
    });
  }

  /**
   * Sets the offset to skip all messages that arrived before the bot started.
   * Prevents replaying stale commands from a previous session.
   *
   * @param run - The run that is starting.
   * @returns Procedure indicating the initial offset was set.
   */
  private async clearOldMessages(run: TelegramPollRun): Promise<Procedure<{ status: string }>> {
    const result = await this._http.getInitialOffset();
    if (result.success && result.data.offset !== 0) {
      this.recordOffset(run, result.data.offset);
    }
    return succeed({ status: 'initial-offset-set' });
  }

  /**
   * Records the next offset to poll from, unless the run was superseded: a
   * newer run has already read a later offset from Telegram.
   *
   * @param run - The run reporting the offset.
   * @param offset - One past the last update the run has seen.
   * @returns True when the offset was recorded.
   */
  private recordOffset(run: TelegramPollRun, offset: number): boolean {
    if (!this.isCurrent(run)) return false;
    this._offset = offset;
    return true;
  }
}
