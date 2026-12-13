/**
 * Maps scraper error codes to user-friendly messages with actionable advice.
 * OCP pattern: add new entries without modifying existing code.
 *
 * Two lookups are layered. {@link SCRAPER_ERROR_ADVICE} matches the provider's
 * error CODE, which is stable. {@link UPSTREAM_FAILURE_SIGNATURES} matches
 * distinctive text inside the provider's error MESSAGE, for failures that
 * arrive under a catch-all code such as `GENERIC` and whose upstream wording
 * misdirects the reader (see the zero-accounts entry).
 */

/** Advice entry with a user-friendly message and a suggested action. */
export interface IErrorAdvice {
  /** Short description of what happened. */
  readonly message: string;
  /** What the user should do to fix it. */
  readonly action: string;
}

/** OCP map of scraper error codes to actionable advice. */
export const SCRAPER_ERROR_ADVICE: Record<string, IErrorAdvice> = {
  INVALID_PASSWORD: {
    message: 'Password incorrect',
    action: 'Verify your password on the bank website',
  },
  INVALID_PHONE_NUMBER: {
    message: 'Invalid Israeli phone number',
    action: 'Use 972XXXXXXXXX or 0XXXXXXXXX in the bank configuration',
  },
  CHANGE_PASSWORD: {
    message: 'Bank requires password change',
    action: 'Update password on bank website, then update config.json',
  },
  ACCOUNT_BLOCKED: {
    message: 'Account is locked/blocked',
    action: 'Contact your bank to unlock the account',
  },
  WAF_BLOCKED: {
    message: 'Blocked by bank firewall (WAF)',
    action: 'Wait 1-2 hours before retrying',
  },
  INVALID_OTP: {
    message: 'OTP code rejected',
    action: 'Code may have expired — enter it quickly next time',
  },
  TWO_FACTOR_RETRIEVER_MISSING: {
    message: 'The bank asked for an OTP but no way to collect one was configured',
    action: 'Set twoFactorAuth: true for this bank and configure Telegram or the mobile app',
  },
  TIMEOUT: {
    message: 'Bank website timed out',
    action: 'Try again later — bank may be under maintenance',
  },
  NO_PASSWORD: {
    message: 'Missing credentials',
    action: 'Check bank config in config.json — password field is empty',
  },
  // Catch-all buckets stay LAST: findCodeAdvice substring-matches in insertion
  // order, so an earlier catch-all would shadow every specific code that
  // happens to contain it. The scraper emits the bare wire values GENERIC and
  // GENERAL_ERROR — neither of which contains the legacy GENERIC_ERROR key —
  // so both are listed explicitly rather than relying on one to match.
  GENERAL_ERROR: {
    message: 'Scraping failed unexpectedly',
    action: 'Bank website may have changed — check for scraper updates',
  },
  GENERIC: {
    message: 'Scraping failed unexpectedly',
    action: 'Bank website may have changed — check for scraper updates',
  },
};

/** A distinctive fragment of an upstream error message, and what it really means. */
export interface IFailureSignature {
  /** Case-insensitive pattern matched against the provider's error message. */
  readonly pattern: RegExp;
  /** Advice shown instead of the upstream wording. */
  readonly advice: IErrorAdvice;
}

/**
 * The scraper's refusal of a second cold login in one scrape (8.7.3+).
 *
 * Shared with token retirement, so the operator advice and the retirement
 * decision always match the same wording. It has no `g` flag, so `test()`
 * keeps no state between calls.
 */
export const BUDGET_SPENT_PATTERN = /already spent its one cold login/iu;

/**
 * A business-level refusal of the session a warm login sent.
 *
 * <p>A warm login is resolved entirely from the saved token, so the provider
 * cannot see that the bank has already revoked the session. PayBox answers its
 * `getKey` key exchange with a body carrying `code: 404`, which upstream
 * reports as `GENERIC` with "getKey missing key material (code=404 …)". Every
 * later run sends the same token and fails the same way, so the importer
 * retires it.
 *
 * <p>An HTTP-level 404 is deliberately absent: it means the endpoint is gone
 * or a proxy refused it, which no stored token can cause. A 401 or 403 is
 * absent too: upstream treats those as an expired session and recovers with a
 * cold login itself.
 *
 * <p>Shared with token retirement, so the retirement decision and the advice
 * shown to the operator always match the same wording. It has no `g` flag, so
 * `test()` keeps no state between calls.
 */
export const WARM_SESSION_REJECTED_PATTERN =
  /getKey missing key material \(code=404\b/iu;

/**
 * Messages scraper 10.1.0 returns from its public boundary before any bank
 * request. The message names only the field, never its value.
 *
 * Shared with the retry classifier, so a failure no retry can fix and the
 * advice shown for it always match the same wording. It has no `g` flag, so
 * `test()` keeps no state between calls.
 */
export const PRE_REQUEST_VALIDATION_PATTERN = new RegExp(
  [
    'startDate must be a valid date',
    'futureMonthsToScrape must be an integer between 0 and 24',
    'persistentAuthState must be a string',
    'persistentAuthState exceeds \\d+ characters',
    'credentials must be an object',
    'Missing or malformed credentials: [A-Za-z_]\\w*(?:, [A-Za-z_]\\w*)*',
    '[A-Za-z_]\\w* exceeds \\d+ characters',
  ].join('|'),
  'u',
);

/**
 * Upstream failures whose own message points the reader at the wrong cause.
 *
 * OCP: add a signature here rather than teaching call sites about bank quirks.
 */
export const UPSTREAM_FAILURE_SIGNATURES: readonly IFailureSignature[] = [
  {
    // Scraper 10.1.0 refuses invalid options and credentials before any bank
    // request. The catch-all GENERIC advice sends the operator looking for a
    // scraper update for a value only they can correct.
    pattern: PRE_REQUEST_VALIDATION_PATTERN,
    advice: {
      message: 'The scraper rejected a credential or saved value before contacting the bank',
      action:
        'Correct the field named in the message in config.json, or remove the saved token '
        + 'or device state it names. No bank request was sent',
    },
  },
  {
    // israeli-bank-scrapers ends a zero-account scrape with "Re-authenticate;
    // a logged-in customer always has at least one account", which reads as a
    // credentials problem. It is not: the scrape only reaches this guard AFTER
    // the login handshake succeeded. Confirmed for visaCal in 13/13 runs where
    // the bank's own dashboard failed to boot, so the session was never
    // completed and the accounts call answered HTTP 500. Sending the operator
    // to re-check a working password wastes the one thing they can act on.
    pattern: /resolved zero accounts/iu,
    advice: {
      message: 'Signed in, but the bank returned no accounts',
      action:
        'Your credentials are fine — the bank\'s own site failed to load. '
        + 'Retry later; if it persists for more than a day the bank has a server-side fault',
    },
  },
  {
    // scraper 8.6.9 added a landing-document guard: some bank edges answer the
    // login URL with a branded 404/maintenance page under HTTP 200. Upstream
    // classifies it as errorType GENERIC, so without this signature the
    // operator is told to "check for scraper updates" — the one action that
    // cannot help, because nothing about the scraper is broken.
    pattern: /INIT_ERROR_DOCUMENT|bank edge served an error document/iu,
    advice: {
      message: 'The bank served an error page instead of its login site',
      action:
        'Nothing is wrong with your credentials or this importer — the bank\'s edge is misrouting. '
        + 'It usually clears within minutes, so retry later',
    },
  },
  {
    // scraper 8.7.3 allows one SMS login per scrape. A run that sends a
    // long-term token falls back to a second cold login when the first fails,
    // and the scraper refuses that second one. The refusal replaces the real
    // failure, and running again with the same token fails the same way.
    pattern: BUDGET_SPENT_PATTERN,
    advice: {
      message: 'The login failed, and the scraper hid the real reason behind its '
        + 'one-SMS-login limit',
      action: 'The importer tries to retire any long-term token this run sent, so the '
        + 'next run logs in without it and either asks for an SMS code (Hapoalim can ask '
        + 'for two) or shows the real reason. If this repeats, remove otpLongTermToken for '
        + 'this bank and keep twoFactorAuth on',
    },
  },
  {
    // A warm login never contacts the bank, so a session the bank revoked
    // locally passes every check and fails at the first authenticated data
    // call. Replaying the token cannot help; retiring it lets the next run log
    // in cold and mint a replacement. The wording is conditional because the
    // lookup also sees a cold run that never sent a token, and a non-GENERIC
    // failure whose text quotes the same wording.
    pattern: WARM_SESSION_REJECTED_PATTERN,
    advice: {
      message: 'A bank call after login was refused',
      action: 'If this is a GENERIC failure and this run sent a long-term token, the '
        + 'importer tries to retire it, so the next run either asks for one SMS code or '
        + 'shows the real error; otherwise retry later and check for an update if it repeats',
    },
  },
];

/**
 * Formats an advice entry into the single-line form shown to the user.
 * @param entry - The advice entry to render.
 * @returns Sentence-formatted advice text.
 */
function renderAdvice(entry: IErrorAdvice): string {
  return `${entry.message}. ${entry.action}.`;
}

/**
 * Finds advice for a known upstream failure signature in an error message.
 * @param errorText - The error message or error type string from the scraper.
 * @returns Formatted advice, or empty string when no signature applies.
 */
function findSignatureAdvice(errorText: string): string {
  /**
   * Tests one signature against the error text.
   * @param signature - Candidate signature from the OCP list.
   * @returns True when this signature describes the failure.
   */
  const matches = (signature: IFailureSignature): boolean =>
    signature.pattern.test(errorText);
  const hit = UPSTREAM_FAILURE_SIGNATURES.find(matches);
  return hit ? renderAdvice(hit.advice) : '';
}

/**
 * Finds advice for a provider error code appearing anywhere in the text.
 * @param errorText - The error message or error type string from the scraper.
 * @returns Formatted advice, or empty string when no code applies.
 */
function findCodeAdvice(errorText: string): string {
  /**
   * Tests one mapped error code against the error text.
   * @param pair - Entry pairing a provider error code with its advice.
   * @returns True when the error text carries this code.
   */
  const matches = (pair: readonly [string, IErrorAdvice]): boolean =>
    errorText.includes(pair[0]);
  const hit = Object.entries(SCRAPER_ERROR_ADVICE).find(matches);
  return hit ? renderAdvice(hit[1]) : '';
}

/**
 * Looks up actionable advice for a scraper error.
 *
 * Matches known upstream message signatures as well as provider error codes.
 * Signatures win: a failure carrying a catch-all code plus recognisable wording
 * is described by the wording, which is the more specific signal.
 * @param errorText - The error message or error type string from the scraper.
 * @returns Formatted advice string, or empty string if nothing matched.
 */
export function getScraperErrorAdvice(errorText: string): string {
  return findSignatureAdvice(errorText) || findCodeAdvice(errorText);
}
