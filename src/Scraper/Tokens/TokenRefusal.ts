/**
 * Retires a long-term token once a run proves it cannot be used again.
 *
 * <p>A warm login is resolved entirely from the token, so the provider cannot
 * see that the bank has already revoked the session. The first authenticated
 * data call then fails: PayBox answers its `getKey` key exchange with a
 * business-level 404, reported as `getKey missing key material`. Replaying that
 * token fails identically on every run, so it is retired. A token the bank
 * rejects at login (HTTP 401 or 403) is left alone: upstream falls back to a
 * cold login in the same run, and a successful cold login mints the token
 * that replaces it.
 *
 * <p>So the run that hits that failure records the token's digest as
 * refused, and the next run's resolver skips that token and logs in with an
 * SMS code. The token is removed from the store too, but only while the store
 * still holds that digest, so a token minted since is kept; that covers a
 * configured token the warm login just persisted. Only this exact result
 * counts, under `GENERIC`, after a sent token. Every other failure may pass,
 * and a run that sent no token cannot blame one.
 *
 * <p>Every failure here costs a warning, never the scrape result. The
 * warnings name the account but never the token or its digest.
 */

import { type IScraperScrapingResult, ScraperErrorTypes } from '@sergienko4/israeli-bank-scrapers';

import { WARM_SESSION_REJECTED_PATTERN } from '../../Errors/ScraperErrorMessages.js';
import type { Procedure } from '../../Types/Procedure.js';
import { fail } from '../../Types/ProcedureHelpers.js';
import { errorMessage } from '../../Utils/Index.js';
import { NO_TOKEN } from './BankTokenRecords.js';
import type { IBankTokenStore, TokenRetirement } from './BankTokenStore.js';
import type { IRefusalWrite, IRefusedTokens } from './RefusedTokens.js';
import tokenDigest from './TokenDigest.js';
import type { IWarmTokenWatch, WarmTokenSource } from './WarmTokenWatch.js';

/** The stores a retirement records the refusal in and removes the token from. */
export interface ITokenRetirementStores {
  readonly bankTokens: IBankTokenStore;
  readonly refusedTokens: IRefusedTokens;
}

/** A token the attempt sent: where it came from and its digest. */
interface ISentDigest {
  readonly source: WarmTokenSource;
  readonly digest: string;
}

/** The attempt whose published token a warm-session refusal retires. */
export interface ICapturedRetirement {
  readonly watch: IWarmTokenWatch;
  readonly captured: string;
  readonly result: IScraperScrapingResult;
}

/**
 * Tells whether a result is the failure the importer retires a token for.
 *
 * <p>The first authenticated call refusing the session a warm login resolved
 * arrives under `GENERIC`; a timeout or a network error that happens to quote
 * the wording must not retire a token.
 * @param result - The attempt's provider result.
 * @returns True for the warm-session refusal.
 */
function isSessionRefusal(result: IScraperScrapingResult): boolean {
  if (result.success || result.errorType !== ScraperErrorTypes.Generic) return false;
  return WARM_SESSION_REJECTED_PATTERN.test(result.errorMessage ?? '');
}

/**
 * Records the token's digest as refused, turning a throw into a failure.
 * @param watch - The attempt's watch, carrying the key.
 * @param sent - The token's source and digest.
 * @param refusedTokens - Registry to record it in.
 * @returns Whether the file was replaced, or why the refusal was not recorded.
 */
function recordRefusal(
  watch: IWarmTokenWatch, sent: ISentDigest, refusedTokens: IRefusedTokens,
): Procedure<IRefusalWrite> {
  try {
    return refusedTokens.refuse(watch.storeKey, sent.digest);
  } catch (error: unknown) {
    const detail = errorMessage(error);
    return fail(`Could not record the refused long-term token for ${watch.storeKey}: ${detail}`);
  }
}

/**
 * Removes the stored token while the store still holds it, turning a throw into a failure.
 * @param watch - The attempt's watch, carrying the key.
 * @param sent - The token's source and digest.
 * @param bankTokens - Store to remove it from.
 * @returns What the entry held, or why it could not be removed.
 */
function removeStored(
  watch: IWarmTokenWatch, sent: ISentDigest, bankTokens: IBankTokenStore,
): Procedure<TokenRetirement> {
  try {
    return bankTokens.removeMatching(watch.storeKey, sent.digest);
  } catch (error: unknown) {
    const detail = errorMessage(error);
    return fail(`Could not remove the long-term token for ${watch.storeKey}: ${detail}`);
  }
}

/**
 * Warns with a failure's message.
 * @param watch - The attempt's watch, carrying the logger.
 * @param outcome - What a store returned.
 * @returns True when the store succeeded.
 */
function succeededOrWarn<T>(watch: IWarmTokenWatch, outcome: Procedure<T>): boolean {
  if (outcome.success) return true;
  watch.logger.warn(`  ⚠️  ${outcome.message}`);
  return false;
}

/**
 * Says whether the token is retired, naming the account but never the token.
 * @param watch - The attempt's watch, carrying the key and logger.
 * @param sent - The token's source.
 * @param isRecorded - Whether its refusal was saved.
 * @returns The same flag.
 */
function reportRetirement(watch: IWarmTokenWatch, sent: ISentDigest, isRecorded: boolean): boolean {
  const notice = `The ${sent.source} long-term token for ${watch.storeKey}`;
  const outcome = isRecorded
    ? 'was not accepted; it is retired, so the next run logs in without it'
    : 'was not accepted and could not be retired, '
      + 'so the next run may repeat this — remove otpLongTermToken';
  watch.logger.warn(`  ⚠️  ${notice} ${outcome}`);
  return isRecorded;
}

/**
 * Records the token as refused and removes its stored copy.
 * @param watch - The attempt's watch, carrying the key and logger.
 * @param sent - The token's source and digest.
 * @param stores - Registry and token store.
 * @returns True when the refusal was saved.
 */
function retire(
  watch: IWarmTokenWatch, sent: ISentDigest, stores: ITokenRetirementStores,
): boolean {
  const recorded = recordRefusal(watch, sent, stores.refusedTokens);
  const isRecorded = succeededOrWarn(watch, recorded);
  const removed = removeStored(watch, sent, stores.bankTokens);
  succeededOrWarn(watch, removed);
  return reportRetirement(watch, sent, isRecorded);
}

/**
 * Retires the token an attempt sent when its result proves it cannot be used.
 *
 * <p>The result itself is never changed; a store that cannot record or
 * remove the token costs a warning, and the next run may send it again.
 * @param watch - The attempt's watch on the token it sent.
 * @param result - The attempt's provider result.
 * @param stores - Registry and token store.
 * @returns True when the token's refusal was saved.
 */
export default function retireRefusedToken(
  watch: IWarmTokenWatch, result: IScraperScrapingResult, stores: ITokenRetirementStores,
): boolean {
  const { decision } = watch;
  if (decision.source === 'none' || !isSessionRefusal(result)) return false;
  return retire(watch, decision, stores);
}

/**
 * Retires the envelope the login callback published during this attempt.
 *
 * <p>PayBox re-wraps a warm session into a new `v1.` envelope on every login,
 * so the callback's string differs from the one the attempt sent while both
 * unwrap to the same session. The store therefore holds a digest the sent
 * token's retirement cannot remove. A cold login's published token is a
 * genuinely new session; when the bank refuses it at the first data call it is
 * dead as well. Both are retired here, without a second operator warning: the
 * refusal warning already names the account.
 * @param request - The attempt's watch, the published token, and its result.
 * @param stores - Registry and token store.
 * @returns True when a captured copy was retired.
 */
export function retireCapturedToken(
  request: ICapturedRetirement, stores: ITokenRetirementStores,
): boolean {
  const { watch, captured, result } = request;
  if (captured === NO_TOKEN || !isSessionRefusal(result)) return false;
  const digest = tokenDigest(captured);
  if (watch.decision.source !== 'none' && watch.decision.digest === digest) return false;
  const sent: ISentDigest = { source: 'stored', digest };
  const recorded = recordRefusal(watch, sent, stores.refusedTokens);
  succeededOrWarn(watch, recorded);
  const removed = removeStored(watch, sent, stores.bankTokens);
  succeededOrWarn(watch, removed);
  return recorded.success;
}
