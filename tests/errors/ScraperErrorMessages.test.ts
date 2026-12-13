import { describe, it, expect } from 'vitest';
import {
  BUDGET_SPENT_PATTERN,
  SCRAPER_ERROR_ADVICE,
  WARM_SESSION_REJECTED_PATTERN,
  getScraperErrorAdvice,
} from '../../src/Errors/ScraperErrorMessages.js';
import { anchored, providerBundle } from '../helpers/UpstreamBundle.js';

describe('ScraperErrorMessages', () => {
  describe('getScraperErrorAdvice', () => {
    it('returns advice for INVALID_PASSWORD', () => {
      const advice = getScraperErrorAdvice('INVALID_PASSWORD');
      expect(advice).toContain('Password incorrect');
      expect(advice).toContain('Verify your password');
    });

    it('returns Israeli phone-format advice for INVALID_PHONE_NUMBER', () => {
      const advice = getScraperErrorAdvice('INVALID_PHONE_NUMBER');
      expect(advice).toContain('Israeli phone number');
      expect(advice).toContain('972XXXXXXXXX');
      expect(advice).toContain('0XXXXXXXXX');
    });

    it('returns advice for CHANGE_PASSWORD', () => {
      const advice = getScraperErrorAdvice('CHANGE_PASSWORD');
      expect(advice).toContain('password change');
    });

    it('returns advice for WAF_BLOCKED', () => {
      const advice = getScraperErrorAdvice('WAF_BLOCKED');
      expect(advice).toContain('Wait 1-2 hours');
    });

    it('returns advice for GENERIC_ERROR', () => {
      const advice = getScraperErrorAdvice('GENERIC_ERROR');
      expect(advice).toContain('unexpectedly');
    });

    // The provider's ScraperErrorTypes enum spells its catch-all buckets
    // "GENERIC" and "GENERAL_ERROR" on the wire. FailureLogShim feeds this
    // lookup `${errorType} ${message}`, so those are the strings that
    // actually arrive — never the longer "GENERIC_ERROR" spelling.
    it.each(['GENERIC', 'GENERAL_ERROR'])(
      'returns advice for the %s wire value the provider actually sends',
      (errorType) => {
        expect(getScraperErrorAdvice(`${errorType} boom`)).toContain('unexpectedly');
      },
    );

    it('still prefers a specific code over the catch-all bucket', () => {
      const advice = getScraperErrorAdvice('INVALID_PASSWORD rejected during GENERIC phase');
      expect(advice).toContain('Password incorrect');
      expect(advice).not.toContain('unexpectedly');
    });

    it('returns advice for all known codes', () => {
      for (const code of Object.keys(SCRAPER_ERROR_ADVICE)) {
        expect(getScraperErrorAdvice(code)).toBeDefined();
      }
    });

    it('returns empty string for unknown error text', () => {
      expect(getScraperErrorAdvice('SOME_RANDOM_ERROR')).toBe('');
    });

    it('returns empty string for empty string', () => {
      expect(getScraperErrorAdvice('')).toBe('');
    });

    it('matches code embedded in longer error message', () => {
      const advice = getScraperErrorAdvice('Error: INVALID_PASSWORD at login');
      expect(advice).toContain('Password incorrect');
    });

    it('does not false-positive on partial match', () => {
      expect(getScraperErrorAdvice('PASSWORD_RESET')).toBe('');
      expect(getScraperErrorAdvice('BLOCK')).toBe('');
      expect(getScraperErrorAdvice('TIME')).toBe('');
    });

    it('returns advice for TWO_FACTOR_RETRIEVER_MISSING', () => {
      const advice = getScraperErrorAdvice('TWO_FACTOR_RETRIEVER_MISSING');
      expect(advice).toContain('no way to collect one was configured');
      expect(advice).toContain('twoFactorAuth: true');
    });
  });

  describe('upstream failure signatures', () => {
    const ZERO_ACCOUNTS = 'GENERIC Hard-model scrape resolved zero accounts — the '
      + 'post-login session is invalid or the accounts response was rejected (a bank '
      + 'error envelope or a non-200). Re-authenticate; a logged-in customer always '
      + 'has at least one account.';

    it('explains a zero-account scrape as a bank-side fault, not bad credentials', () => {
      const advice = getScraperErrorAdvice(ZERO_ACCOUNTS);
      expect(advice).toContain('Signed in, but the bank returned no accounts');
      expect(advice).toContain('credentials are fine');
    });

    it('does not tell the user to re-check their password', () => {
      const advice = getScraperErrorAdvice(ZERO_ACCOUNTS);
      expect(advice).not.toContain('Password incorrect');
      expect(advice).not.toContain('Verify your password');
    });

    it('matches the signature regardless of case', () => {
      expect(getScraperErrorAdvice('RESOLVED ZERO ACCOUNTS')).toContain('bank returned no accounts');
    });

    it('prefers a message signature over a catch-all error code', () => {
      const advice = getScraperErrorAdvice(`GENERIC_ERROR ${ZERO_ACCOUNTS}`);
      expect(advice).toContain('bank returned no accounts');
      expect(advice).not.toContain('unexpectedly');
    });

    it('still falls back to code advice when no signature matches', () => {
      const advice = getScraperErrorAdvice('INVALID_PASSWORD scrape produced no rows');
      expect(advice).toContain('Password incorrect');
    });

    it('does not fire on unrelated account wording', () => {
      expect(getScraperErrorAdvice('found zero transactions in the account')).toBe('');
    });
  });

  /**
   * Scraper 8.6.9 (upstream PR #530) added an INIT guard for a bank edge that
   * serves a branded 404 under HTTP 200. It is raised as ScraperErrorTypes
   * .Generic, so without a signature it lands in the catch-all bucket and the
   * operator is told the "bank website may have changed" — which sends them
   * looking for a scraper update for what is a transient bank-side fault.
   */
  describe('soft-404 landing document (scraper 8.6.9)', () => {
    // Copied verbatim from the provider's errorDocumentMessage() so this
    // suite fails loudly if the wording our signature matches on drifts.
    const SOFT_404 =
      'GENERIC INIT_ERROR_DOCUMENT: bank edge served an error document, '
      + 'not the bank page (https://www.example-bank.co.il/)';

    it('explains the failure as a bank-side error page', () => {
      const advice = getScraperErrorAdvice(SOFT_404);
      expect(advice).toContain('error page');
    });

    it('does not blame a stale scraper for a transient bank fault', () => {
      const advice = getScraperErrorAdvice(SOFT_404);
      expect(advice).not.toContain('check for scraper updates');
    });

    it('does not fire on an ordinary GENERIC failure', () => {
      const advice = getScraperErrorAdvice('GENERIC navigation timed out');
      expect(advice).not.toContain('error page');
    });
  });

  /**
   * Scraper 8.7.3 allows one SMS login per scrape. A run that sends a long-term
   * token can fail its first cold login and then be refused a second one, so the
   * operator sees the refusal instead of the real failure. Running again with
   * the same token fails the same way, so the advice must not promise that it
   * helps.
   */
  describe('one SMS login per scrape (scraper 8.7.3)', () => {
    const BUDGET_ADVICE = 'The login failed, and the scraper hid the real reason behind '
      + 'its one-SMS-login limit. The importer tries to retire any long-term token this run '
      + 'sent, so the next run logs in without it and either asks for an SMS code (Hapoalim '
      + 'can ask for two) or shows the real reason. If this repeats, remove otpLongTermToken '
      + 'for this bank and keep twoFactorAuth on.';
    const GENERIC_ADVICE = 'Scraping failed unexpectedly. '
      + 'Bank website may have changed — check for scraper updates.';

    it('says the run used its one SMS login when a second login is refused', () => {
      const advice = getScraperErrorAdvice('GENERIC this scrape has already spent its one '
        + 'cold login; the session cannot be re-minted in-run — start a new scrape');
      expect(advice).toBe(BUDGET_ADVICE);
    });

    it('keeps the catch-all advice for other SMS login failures', () => {
      expect(getScraperErrorAdvice('GENERIC cold login timed out')).toBe(GENERIC_ADVICE);
    });

    it('matches the wording the installed scraper sends', () => {
      expect(getScraperErrorAdvice(`GENERIC ${providerBudgetMessage()}`)).toBe(BUDGET_ADVICE);
    });

    it('shares its pattern, so token retirement fires on the same wording', () => {
      expect(BUDGET_SPENT_PATTERN.test(providerBudgetMessage())).toBe(true);
      expect(BUDGET_SPENT_PATTERN.test('GENERIC cold login timed out')).toBe(false);
    });
  });

  /**
   * A warm login never contacts the bank, so a revoked session passes every
   * local check and fails at the first authenticated data call. The catch-all
   * advice would send the operator looking for a scraper update; the bank has
   * only refused the session.
   */
  describe('a warm session refused at the first data call', () => {
    const SESSION_ADVICE = 'A bank call after login was refused. '
      + 'If this is a GENERIC failure and this run sent a long-term token, the '
      + 'importer tries to retire it, so the next run either asks for one SMS code or '
      + 'shows the real error; otherwise retry later and check for an update if it repeats.';

    it.each([
      'GENERIC getKey missing key material (code=404 keys=[explanation,code,name,message])',
      'getKey missing key material (code=404 keys=[explanation,code,name,message])',
    ])('names the refused session for %s', (errorText) => {
      expect(getScraperErrorAdvice(errorText)).toBe(SESSION_ADVICE);
    });

    it.each([
      'GENERIC getKey missing key material (code=500 keys=[explanation,code,name,message])',
      'GENERIC getKey missing key material (code=n/a keys=[explanation,code,name,message])',
      'GENERIC bootstrap HTTP 401',
      'GENERIC bootstrap HTTP 403',
      'GENERIC bootstrap HTTP 404',
      'GENERIC bootstrap HTTP 4040',
      'GENERIC POST /login HTTP 404: not found',
      'GENERIC navigation timed out',
    ])('keeps the catch-all advice for %s', (errorText) => {
      const advice = getScraperErrorAdvice(errorText);

      expect(advice).toContain('Scraping failed unexpectedly');
      expect(advice).not.toContain('A bank call after login was refused');
    });

    it('shares its pattern, so token retirement fires on the same wording', () => {
      expect(WARM_SESSION_REJECTED_PATTERN.test(
        'getKey missing key material (code=404 keys=[explanation,code,name,message])',
      )).toBe(true);
      expect(WARM_SESSION_REJECTED_PATTERN.test('getKey missing key material (code=500 keys=[])')).toBe(false);
      expect(WARM_SESSION_REJECTED_PATTERN.test('bootstrap HTTP 404')).toBe(false);
      expect(WARM_SESSION_REJECTED_PATTERN.test('GENERIC navigation timed out')).toBe(false);
    });

    it('matches the wording the installed scraper sends', () => {
      const template = anchored(providerBundle(), /`(?<value>getKey missing key material \(\$\{shape\}\))`/u);
      const shape = anchored(providerBundle(), /`(?<value>code=\$\{code\} keys=\[\$\{keys\}\])`/u);
      const body = shape.replace('${code}', '404').replace('${keys}', 'explanation,code,name,message');
      const message = template.replace('${shape}', body);

      expect(message).toBe(
        'getKey missing key material (code=404 keys=[explanation,code,name,message])',
      );
      expect(WARM_SESSION_REJECTED_PATTERN.test(message)).toBe(true);
      expect(WARM_SESSION_REJECTED_PATTERN.test(message.replace('code=404', 'code=500'))).toBe(false);
    });
  });

  /**
   * Scraper 10.1.0 validates options and credentials at its public boundary and
   * fails before any bank request. The message names only the field, so the
   * catch-all advice would tell the operator to check for a scraper update for
   * a value they can correct themselves.
   */
  describe('pre-request boundary validation (scraper 10.1.0)', () => {
    it.each([
      'GENERIC otpLongTermToken exceeds 16384 characters',
      'GENERIC persistentAuthState exceeds 32768 characters',
      'GENERIC persistentAuthState must be a string',
      'GENERIC Missing or malformed credentials: password, userCode',
      'GENERIC password exceeds 256 characters',
      'GENERIC startDate must be a valid date',
    ])('explains %s as a config problem, not a bank fault', (errorText) => {
      const advice = getScraperErrorAdvice(errorText);

      expect(advice).toContain('rejected a credential or saved value');
      expect(advice).toContain('No bank request was sent');
      expect(advice).not.toContain('check for scraper updates');
    });

    it('does not fire on an ordinary GENERIC failure', () => {
      expect(getScraperErrorAdvice('GENERIC navigation timed out'))
        .not.toContain('rejected a credential');
    });

    it.each([
      'startDate must be a valid date',
      'futureMonthsToScrape must be an integer between 0 and ',
      'persistentAuthState must be a string',
      'persistentAuthState exceeds ',
      'credentials must be an object',
      'Missing or malformed credentials: ',
    ])('still matches the wording the installed scraper sends: %s', (phrase) => {
      expect(providerBundle()).toContain(phrase);
    });
  });
});

/**
 * Reads the provider's one-SMS-login refusal from the installed bundle. The
 * provider exports no constant for it, so the drift check reads the source.
 * @returns The decoded message; throws if the wording is gone.
 */
function providerBudgetMessage(): string {
  const literal = anchored(providerBundle(), /"(?<value>[^"\n]*already spent its one cold login[^"\n]*)"/u);
  return JSON.parse(`"${literal}"`) as string;
}
