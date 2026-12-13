/**
 * E2E: logging in with the stored long-term token through the real import assembly.
 *
 * <p>A long-term token is what lets an unattended run skip the SMS login, and
 * for PayBox it logs in by itself, so the token a run sends decides whose
 * account it imports. This suite drives the shipped composition through
 * {@link runImport}, once for each bank that still logs in with one
 * ({@link LONG_TERM_TOKEN_BANKS}), against a fake bank
 * ({@link openApiDirectBank}) that knows its customers, honours only the
 * latest fresh token it minted for each account, imports the account the
 * token belongs to, and charges one SMS code for a cold login.
 *
 * <p>Each account returns its own account number, so a run that sends a token
 * for the wrong login shows up as the wrong account, not just a wrong call.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import loginFingerprint from '../../src/Scraper/Tokens/LoginFingerprint.js';
import tokenDigest from '../../src/Scraper/Tokens/TokenDigest.js';
import type { IBankConfig } from '../../src/Types/Index.js';
import type { IApiDirectBank } from '../helpers/apiDirectBanks.js';
import { accountOf, LONG_TERM_TOKEN_BANKS } from '../helpers/apiDirectBanks.js';
import type { IFakeApiDirectBank } from './helpers/fakeApiDirectBank.js';
import { accountNumberOf, codeRequestRefusalOf, openApiDirectBank } from './helpers/fakeApiDirectBank.js';
import type { IRun, ITokenStoreDir, SpyLogger } from './helpers/warmStartHarness.js';
import {
  closeTokenStore, countingPrompter, everythingLogged, openTokenStore, runImport, storedTokens,
} from './helpers/warmStartHarness.js';

const provider = vi.hoisted(() => ({ createScraper: vi.fn() }));
vi.mock('@sergienko4/israeli-bank-scrapers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sergienko4/israeli-bank-scrapers')>();
  return { ...actual, createScraper: provider.createScraper };
});

/** One run, and how many SMS codes it asked the operator for. */
interface IReplayRun extends IRun {
  readonly smsCount: number;
}

/** A way the bank stops honouring a token it minted. */
interface IRefusal {
  readonly why: string;
  readonly refuse: (bank: IFakeApiDirectBank, bankConfig: IBankConfig) => void;
}

/** A way the token file can fail, and the warning the run gives for it. */
interface IBrokenStore {
  readonly why: string;
  readonly breakStore: () => void;
  readonly warning: (storeKey: string) => string;
}

/** What upstream returns when a cold login is due and the credentials carry no SMS code retriever. */
const NO_RETRIEVER = { success: false, errorType: 'TWO_FACTOR_RETRIEVER_MISSING' };

/** What upstream reports when PayBox refuses a warmed session at its key exchange. */
const PAYBOX_KEY_REJECTED = 'getKey missing key material '
  + '(code=404 keys=[explanation,code,name,message])';

/** How a run ends when the bank refuses its warmed session at the first data call. */
const SESSION_REFUSED = {
  success: false, errorType: 'GENERIC', errorMessage: expect.stringContaining('getKey missing key material'),
};

let store: ITokenStoreDir;

/**
 * Imports one entry, with a prompter that counts the SMS codes it is asked for.
 * @param entry - The entry's name.
 * @param bankConfig - The entry's config.
 * @returns The run, and how many SMS codes it asked for.
 */
async function importOnce(entry: string, bankConfig: IBankConfig): Promise<IReplayRun> {
  const sms = countingPrompter();
  const run = await runImport({ entry, bankConfig, prompter: sms.prompter });
  return { ...run, smsCount: sms.smsCount() };
}

/**
 * Imports one entry that may fail by throwing, counting the SMS codes it asks for.
 * @param entry - The entry's name.
 * @param bankConfig - The entry's config.
 * @returns The run's result or what it threw, and how many SMS codes it asked for.
 */
async function importSettled(entry: string, bankConfig: IBankConfig): Promise<{ outcome: unknown; smsCount: number }> {
  const sms = countingPrompter();
  const outcome = await runImport({ entry, bankConfig, prompter: sms.prompter })
    .then((run) => run.result, (error: unknown) => error);
  return { outcome, smsCount: sms.smsCount() };
}

/**
 * Reads the number of the account a run imported.
 * @param run - The run.
 * @returns The first account's number, if any.
 */
function importedAccount(run: IRun): string | undefined {
  return run.result.accounts?.[0]?.accountNumber;
}

/**
 * Serialises what a logger method was called with, for message checks.
 * @param spy - One logger method.
 * @returns All its calls as one string.
 */
function said(spy: SpyLogger['info']): string {
  return JSON.stringify(spy.mock.calls);
}

/**
 * Names the file the importer records refused tokens in.
 * @returns Its path, beside the token file.
 */
function refusedPath(): string {
  return join(store.directory, 'bank-tokens.refused.json');
}

/**
 * Lists the warnings a run gave about a token it sent and the bank did not accept.
 * @param run - The run.
 * @returns Each such warning, in order.
 */
function notAcceptedWarnings(run: IRun): string[] {
  return run.logger.warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('was not accepted'));
}

const refusals: IRefusal[] = [
  {
    why: 'a revoked',
    refuse: (bank, bankConfig): void => { bank.revoke(bankConfig); },
  },
  {
    why: 'an expired',
    refuse: (bank, bankConfig): void => { bank.expire(bankConfig); },
  },
];

const damagedFile: IBrokenStore = {
  why: 'is damaged',
  breakStore: (): void => {
    rmSync(store.tokensPath);
    mkdirSync(store.tokensPath);
  },
  warning: (storeKey) => `The token file is damaged, so the configured long-term token for ${storeKey} is not sent`,
};

const brokenStores: IBrokenStore[] = [
  damagedFile,
  {
    why: 'cannot be read',
    breakStore: (): void => {
      const notADirectory = join(store.directory, 'not-a-directory');
      writeFileSync(notADirectory, '');
      process.env.BANK_TOKENS_PATH = join(notADirectory, 'bank-tokens.json');
    },
    warning: (storeKey) => `Could not read the long-term token for ${storeKey}`,
  },
];

describe.each(LONG_TERM_TOKEN_BANKS)('E2E: long-term token replay, $name', (row: IApiDirectBank) => {
  const [FIRST, SECOND] = row.entries;
  let bank: IFakeApiDirectBank;

  /**
   * Names the store key of one of this bank's entries.
   * @param entry - The entry's name.
   * @returns `<bankId>:<entry>`.
   */
  const keyOf = (entry: string): string => `${row.bankId}:${entry}`;

  /**
   * Fingerprints an entry's login the way the importer binds tokens.
   * @param bankConfig - The entry's config.
   * @returns The login fingerprint.
   */
  const loginOf = (bankConfig: IBankConfig): string => {
    const login = loginFingerprint(row.companyType, bankConfig);
    if (!login.success) throw new Error(login.message);
    return login.data;
  };

  /**
   * Names the account number the bank returns for an entry's login.
   * @param bankConfig - The entry's config.
   * @returns The account number.
   */
  const accountNumberFor = (bankConfig: IBankConfig): string => accountNumberOf(accountOf(row, bankConfig));

  /**
   * Fails a case when any run logged a token the bank minted, or its digest.
   * @param runs - The case's runs.
   * @returns Nothing.
   */
  const expectNoTokenLogged = (runs: readonly IRun[]): void => {
    const logged = runs.map((run) => everythingLogged(run.logger)).join('\n');
    for (const token of bank.minted) {
      expect(logged).not.toContain(token);
      expect(logged).not.toContain(tokenDigest(token));
    }
  };

  beforeEach(() => {
    vi.clearAllMocks();
    store = openTokenStore('warm-start-replay-');
    bank = openApiDirectBank(provider.createScraper, row);
  });

  afterEach(() => {
    closeTokenStore(store);
  });

  it('logs in cold with one SMS, then with the stored token and no SMS', async () => {
    const entry = bank.customer();

    const cold = await importOnce(FIRST, entry);
    const warm = await importOnce(FIRST, entry);

    expect([cold.smsCount, warm.smsCount]).toEqual([1, 0]);
    expect(bank.sent).toEqual([undefined, bank.minted[0]]);
    expect(importedAccount(warm)).toBe(accountNumberFor(entry));
    expect(said(warm.logger.info)).toContain(`Using the stored long-term token for ${keyOf(FIRST)}`);
  });

  it('logs in with the stored token and no SMS when twoFactorAuth is off', async () => {
    const entry = bank.customer();
    await importOnce(FIRST, entry);

    const unattended = await importOnce(FIRST, { ...entry, twoFactorAuth: false });

    expect(unattended.result.success).toBe(true);
    expect(unattended.smsCount).toBe(0);
    expect(bank.sent.at(-1)).toBe(bank.minted[0]);
  });

  it.each(refusals)('pays one SMS for $why token, then logs in with its replacement', async ({ refuse }) => {
    const entry = bank.customer();
    await importOnce(FIRST, entry);
    refuse(bank, entry);

    const refused = await importOnce(FIRST, entry);
    const replaced = await importOnce(FIRST, entry);

    expect([refused.smsCount, replaced.smsCount]).toEqual([1, 0]);
    expect(bank.sent).toEqual([undefined, bank.minted[0], bank.minted[1]]);
    expect(storedTokens(store.tokensPath)[keyOf(FIRST)]?.token).toBe(bank.minted[1]);
  });

  it.each(refusals)('warns once that $why token was not accepted, so the run logs in with an SMS', async ({
    refuse,
  }) => {
    const entry = bank.customer();
    await importOnce(FIRST, entry);
    refuse(bank, entry);

    const refused = await importOnce(FIRST, entry);

    expect(notAcceptedWarnings(refused)).toEqual([
      `  ⚠️  The long-term token for ${keyOf(FIRST)} was not accepted, so this run logs in with an SMS code`,
    ]);
  });

  it.each(refusals)('says how to fix it when $why token is not accepted and twoFactorAuth is off', async ({
    refuse,
  }) => {
    const entry = bank.customer();
    await importOnce(FIRST, entry);
    refuse(bank, entry);

    const stuck = await importOnce(FIRST, { ...entry, twoFactorAuth: false });

    expect(notAcceptedWarnings(stuck)).toEqual([
      `  ⚠️  The long-term token for ${keyOf(FIRST)} was not accepted, and this run cannot ask for an SMS code: `
      + 'turn on twoFactorAuth for one SMS login',
    ]);
  });

  it('gives no such warning when the token is accepted, or when none is sent', async () => {
    const entry = bank.customer();
    const cold = await importOnce(FIRST, entry);
    const warm = await importOnce(FIRST, entry);
    const moved = await importOnce(FIRST, bank.movedTo(entry));

    expect([cold, warm, moved].map((run) => run.smsCount)).toEqual([1, 0, 1]);
    expect([cold, warm, moved].flatMap(notAcceptedWarnings)).toEqual([]);
  });

  /**
   * A warm login never contacts the bank, so a session the bank has revoked
   * passes every local check and fails at the first authenticated data call.
   * Upstream reports PayBox's answer as `getKey missing key material`.
   * Sending the same token again fails identically, so the run that hits it
   * must retire the token, and no later run may send it again.
   */
  describe('a warm session rejected at its first data call', () => {
    it('retires the stored token, then logs in with one SMS and warms with its replacement', async () => {
      const entry = bank.customer();
      const first = await importOnce(FIRST, entry);
      bank.refuseNextWarmDataCall(PAYBOX_KEY_REJECTED);

      const refused = await importOnce(FIRST, entry);
      const cold = await importOnce(FIRST, entry);
      const warm = await importOnce(FIRST, entry);

      expect(refused.result).toMatchObject(SESSION_REFUSED);
      expect([refused.smsCount, cold.smsCount, warm.smsCount]).toEqual([0, 1, 0]);
      expect(bank.sent).toEqual([undefined, bank.minted[0], undefined, bank.minted[1]]);
      expect(bank.minted).toHaveLength(2);
      expect(storedTokens(store.tokensPath)[keyOf(FIRST)]?.token).toBe(bank.minted[1]);
      expect(importedAccount(warm)).toBe(accountNumberFor(entry));
      expect(said(refused.logger.warn)).toContain(`The stored long-term token for ${keyOf(FIRST)} `
        + 'was not accepted; it is retired, so the next run logs in without it');
      expect(readFileSync(refusedPath(), 'utf8')).not.toContain(bank.minted[0]);
      expect(JSON.parse(readFileSync(refusedPath(), 'utf8'))[keyOf(FIRST)]).toEqual([tokenDigest(bank.minted[0])]);
      expectNoTokenLogged([first, refused, cold, warm]);
    });

    it('removes a refused configured token the warm login had just persisted', async () => {
      const entry = bank.customer();
      const configured = bank.mintElsewhere(entry);
      bank.refuseNextWarmDataCall(PAYBOX_KEY_REJECTED);

      const refused = await importOnce(FIRST, { ...entry, otpLongTermToken: configured });
      const afterRefusal = storedTokens(store.tokensPath)[keyOf(FIRST)];
      const cold = await importOnce(FIRST, { ...entry, otpLongTermToken: configured });
      const warm = await importOnce(FIRST, { ...entry, otpLongTermToken: configured });

      expect(afterRefusal).toBeUndefined();
      expect([refused.smsCount, cold.smsCount, warm.smsCount]).toEqual([0, 1, 0]);
      expect(bank.sent).toEqual([configured, undefined, bank.minted[1]]);
      expect(storedTokens(store.tokensPath)[keyOf(FIRST)]?.token).toBe(bank.minted[1]);
      expect(said(refused.logger.warn)).toContain(`The configured long-term token for ${keyOf(FIRST)} `
        + 'was not accepted; it is retired, so the next run logs in without it');
      expect(said(cold.logger.warn)).toContain(`The configured long-term token for ${keyOf(FIRST)} `
        + 'was not accepted before, so it is not sent — remove or replace otpLongTermToken');
      expect(JSON.parse(readFileSync(refusedPath(), 'utf8'))[keyOf(FIRST)]).toEqual([tokenDigest(configured)]);
      expectNoTokenLogged([refused, cold, warm]);
    });

    it('removes the re-wrapped copy of the same refused session', async () => {
      const entry = bank.customer();
      bank.rewrapPublishedTokens();
      await importOnce(FIRST, entry);
      bank.refuseNextWarmDataCall(PAYBOX_KEY_REJECTED);

      const refused = await importOnce(FIRST, entry);
      expect(storedTokens(store.tokensPath)[keyOf(FIRST)]).toBeUndefined();

      const cold = await importOnce(FIRST, entry);
      const warm = await importOnce(FIRST, entry);

      expect([refused.smsCount, cold.smsCount, warm.smsCount]).toEqual([0, 1, 0]);
      expect(importedAccount(warm)).toBe(accountNumberFor(entry));
      expect(storedTokens(store.tokensPath)[keyOf(FIRST)]?.token).toBe(bank.minted.at(-1));
    });

    it('never falls back to a configured token that is the stored one it retired', async () => {
      const entry = bank.customer();
      await importOnce(FIRST, entry);
      const configured = { ...entry, otpLongTermToken: bank.minted[0] };
      bank.refuseNextWarmDataCall(PAYBOX_KEY_REJECTED);

      const refused = await importOnce(FIRST, configured);
      const cold = await importOnce(FIRST, configured);

      expect(refused.result).toMatchObject(SESSION_REFUSED);
      expect(bank.sent).toEqual([undefined, bank.minted[0], undefined]);
      expect(cold.smsCount).toBe(1);
      expect(said(cold.logger.warn)).toContain(`The configured long-term token for ${keyOf(FIRST)} `
        + 'was not accepted before, so it is not sent');
      expectNoTokenLogged([refused, cold]);
    });

    it('never sends a retired token from an entry of another login', async () => {
      const owner = bank.customer();
      const first = await importOnce(FIRST, owner);
      bank.refuseNextWarmDataCall(PAYBOX_KEY_REJECTED);
      const refused = await importOnce(FIRST, owner);
      const clone = bank.customer({ otpLongTermToken: bank.minted[0] });
      expect(loginOf(clone)).not.toBe(loginOf(owner));

      const cloned = await importOnce(SECOND, clone);

      expect(refused.result).toMatchObject(SESSION_REFUSED);
      expect(storedTokens(store.tokensPath)[keyOf(FIRST)]).toBeUndefined();
      expect(bank.sent).toEqual([undefined, bank.minted[0], undefined]);
      expect(cloned.smsCount).toBe(1);
      expect(importedAccount(cloned)).toBe(accountNumberFor(clone));
      expect(said(cloned.logger.warn)).toContain(`The configured long-term token for ${keyOf(SECOND)} `
        + 'was not accepted before, so it is not sent');
      expectNoTokenLogged([first, refused, cloned]);
    });

    it('does not retire the token while the bank still accepts it', async () => {
      const entry = bank.customer();
      await importOnce(FIRST, entry);

      const warm = await importOnce(FIRST, entry);

      expect(warm.smsCount).toBe(0);
      expect(bank.sent).toEqual([undefined, bank.minted[0]]);
      expect(existsSync(refusedPath())).toBe(false);
      expect(storedTokens(store.tokensPath)[keyOf(FIRST)]?.token).toBe(bank.minted[0]);
    });
  });

  it.each(refusals)('fails with no SMS for $why token when twoFactorAuth is off, keeping the token', async ({
    refuse,
  }) => {
    const entry = bank.customer();
    await importOnce(FIRST, entry);
    refuse(bank, entry);

    const stuck = await importSettled(FIRST, { ...entry, twoFactorAuth: false });

    expect(stuck.outcome).toMatchObject(NO_RETRIEVER);
    expect(stuck.smsCount).toBe(0);
    expect(bank.sent).toEqual([undefined, bank.minted[0]]);
    expect(storedTokens(store.tokensPath)[keyOf(FIRST)]?.token).toBe(bank.minted[0]);
  });

  it.each(refusals)('fails after one SMS when the code for $why token is rejected, keeping the token', async ({
    refuse,
  }) => {
    const entry = bank.customer();
    await importOnce(FIRST, entry);
    refuse(bank, entry);
    bank.rejectNextCode();

    const rejected = await importSettled(FIRST, entry);

    expect(rejected.outcome).toMatchObject({ success: false, errorType: 'INVALID_OTP' });
    expect(rejected.smsCount).toBe(1);
    expect(bank.minted).toHaveLength(1);
    expect(storedTokens(store.tokensPath)[keyOf(FIRST)]?.token).toBe(bank.minted[0]);
  });

  it('keeps a token per entry, so two entries of one bank both log in without SMS', async () => {
    const first = bank.customer();
    const second = bank.customer();
    expect(loginOf(second)).not.toBe(loginOf(first));
    await importOnce(FIRST, first);
    await importOnce(SECOND, second);

    const again = [await importOnce(FIRST, first), await importOnce(SECOND, second)];

    expect(again.map((run) => run.smsCount)).toEqual([0, 0]);
    expect(again.map(importedAccount)).toEqual([accountNumberFor(first), accountNumberFor(second)]);
  });

  it('never sends the stored token after the login changes, and binds the new one', async () => {
    const before = bank.customer();
    await importOnce(FIRST, before);
    const after = bank.movedTo(before);
    expect(loginOf(after)).not.toBe(loginOf(before));

    const changed = await importOnce(FIRST, after);

    expect(bank.sent[1]).toBeUndefined();
    expect(changed.smsCount).toBe(1);
    expect(importedAccount(changed)).toBe(accountNumberFor(after));
    expect(storedTokens(store.tokensPath)[keyOf(FIRST)]).toMatchObject({ token: bank.minted[1], login: loginOf(after) });
  });

  it('never sends a configured token minted for another login', async () => {
    const owner = bank.customer();
    await importOnce(FIRST, owner);
    const clone = bank.customer({ otpLongTermToken: bank.minted[0] });
    expect(loginOf(clone)).not.toBe(loginOf(owner));

    const cloned = await importOnce(SECOND, clone);

    expect(bank.sent[1]).toBeUndefined();
    expect(importedAccount(cloned)).toBe(accountNumberFor(clone));
    expect(said(cloned.logger.warn)).toContain(
      `The configured long-term token for ${keyOf(SECOND)} belongs to another login, so it is not sent`,
    );
  });

  it('sends a configured token the store has never seen, with no SMS, and binds it to the login', async () => {
    const entry = bank.customer();
    const seed = bank.mintElsewhere(entry);

    const seeded = await importOnce(FIRST, { ...entry, otpLongTermToken: seed });

    expect(seeded.smsCount).toBe(0);
    expect(bank.sent).toEqual([seed]);
    expect(importedAccount(seeded)).toBe(accountNumberFor(entry));
    expect(storedTokens(store.tokensPath)[keyOf(FIRST)]).toMatchObject({ token: seed, login: loginOf(entry) });
  });

  it('sends no configured token the store has never seen while the list of refused tokens is damaged', async () => {
    const entry = bank.customer();
    const seed = bank.mintElsewhere(entry);
    writeFileSync(refusedPath(), JSON.stringify({ [keyOf(SECOND)]: 'junk' }), { mode: 0o600 });

    const unvouched = await importOnce(FIRST, { ...entry, otpLongTermToken: seed });

    expect(bank.sent).toEqual([undefined]);
    expect(unvouched.smsCount).toBe(1);
    expect(importedAccount(unvouched)).toBe(accountNumberFor(entry));
    expect(said(unvouched.logger.warn)).toContain(`The configured long-term token for ${keyOf(FIRST)} `
      + 'is not saved for this login, and the list of tokens that were not accepted could not be fully read, '
      + 'so it is not sent');
  });

  it.each(brokenStores)('sends no token, not even its own configured one, when the token file $why', async ({
    breakStore, warning,
  }) => {
    const entry = bank.customer();
    await importOnce(FIRST, entry);
    breakStore();

    const broken = await importOnce(FIRST, { ...entry, otpLongTermToken: bank.minted[0] });

    expect(bank.sent[1]).toBeUndefined();
    expect(broken.smsCount).toBe(1);
    expect(said(broken.logger.warn)).toContain(warning(keyOf(FIRST)));
  });

  it('warns when the token file is damaged and no token is configured, then logs in with an SMS', async () => {
    const entry = bank.customer();
    await importOnce(FIRST, entry);
    damagedFile.breakStore();

    const broken = await importOnce(FIRST, entry);

    expect(bank.sent[1]).toBeUndefined();
    expect(broken.smsCount).toBe(1);
    expect(said(broken.logger.warn)).toContain(
      `The token file is damaged and holds no usable long-term token for ${keyOf(FIRST)}`,
    );
  });

  it('fails, and says how to fix it, when twoFactorAuth is off and no token is usable', async () => {
    const entry = bank.customer({ twoFactorAuth: false });

    const stuck = await importOnce(FIRST, entry);

    expect(stuck.result).toMatchObject(NO_RETRIEVER);
    expect(stuck.smsCount).toBe(0);
    expect(bank.sent).toEqual([undefined]);
    expect(said(stuck.logger.warn)).toContain(
      `No usable long-term token for ${keyOf(FIRST)}, and this run cannot ask for an SMS code: `
      + 'turn on twoFactorAuth for one SMS login, or restore the token file',
    );
  });

  it('never logs a token, cold, warm, revoked, expired or after a login change', async () => {
    const entry = bank.customer();
    const runs = [await importOnce(FIRST, entry), await importOnce(FIRST, entry)];
    bank.revoke(entry);
    runs.push(await importOnce(FIRST, entry));
    bank.expire(entry);
    runs.push(await importOnce(FIRST, entry), await importOnce(FIRST, bank.movedTo(entry)));

    const logged = runs.map((run) => everythingLogged(run.logger)).join('\n');

    expect(bank.minted).toHaveLength(4);
    for (const token of bank.minted) expect(logged).not.toContain(token);
  });

  /**
   * When the bank rate-limits the SMS code request of a cold login, upstream
   * reports `WAF_BLOCKED`, whether or not a token was sent first. That proves
   * nothing about the token, so the run keeps it, and the first run the bank
   * sends a code for logs in with one SMS.
   */
  describe('a cold login refused before the SMS code, after a token', () => {
    /** What upstream reports when the bank refuses to send the code. */
    const codeNotSent = (): Record<string, unknown> => ({
      success: false, errorType: 'WAF_BLOCKED', errorMessage: codeRequestRefusalOf(row),
    });

    it('shows why the code was not sent, and keeps sending the configured token', async () => {
      const entry = bank.customer();
      const seed = bank.mintElsewhere(entry);
      bank.revoke(entry);
      bank.refuseCodeRequests();
      const configured = { ...entry, otpLongTermToken: seed };

      const refused = await importOnce(FIRST, configured);
      const again = await importOnce(FIRST, configured);

      expect(refused.result).toMatchObject(codeNotSent());
      expect(again.result).toMatchObject(codeNotSent());
      expect([refused.smsCount, again.smsCount]).toEqual([0, 0]);
      expect(bank.sent).toEqual([seed, seed]);
      expect([refused, again].flatMap(notAcceptedWarnings)).toEqual([]);
      expect(existsSync(refusedPath())).toBe(false);
      expectNoTokenLogged([refused, again]);
    });

    it('logs in with one SMS once the bank sends codes again, then warms with the new token', async () => {
      const entry = bank.customer();
      const seed = bank.mintElsewhere(entry);
      bank.revoke(entry);
      bank.refuseCodeRequests(1);
      const configured = { ...entry, otpLongTermToken: seed };

      const refused = await importOnce(FIRST, configured);
      const cold = await importOnce(FIRST, configured);
      const warm = await importOnce(FIRST, configured);

      expect(refused.result).toMatchObject(codeNotSent());
      expect([refused.smsCount, cold.smsCount, warm.smsCount]).toEqual([0, 1, 0]);
      expect(bank.sent).toEqual([seed, seed, bank.minted[1]]);
      expect([cold, warm].map(importedAccount)).toEqual([accountNumberFor(entry), accountNumberFor(entry)]);
      expect(storedTokens(store.tokensPath)[keyOf(FIRST)]?.token).toBe(bank.minted[1]);
      expectNoTokenLogged([refused, cold, warm]);
    });

    it.each(refusals)('keeps $why stored token, then logs in with one SMS and warms with its replacement', async ({
      refuse,
    }) => {
      const entry = bank.customer();
      const first = await importOnce(FIRST, entry);
      refuse(bank, entry);
      bank.refuseCodeRequests(1);

      const refused = await importOnce(FIRST, entry);
      const kept = storedTokens(store.tokensPath)[keyOf(FIRST)]?.token;
      const cold = await importOnce(FIRST, entry);
      const warm = await importOnce(FIRST, entry);

      expect(refused.result).toMatchObject(codeNotSent());
      expect(kept).toBe(bank.minted[0]);
      expect([refused.smsCount, cold.smsCount, warm.smsCount]).toEqual([0, 1, 0]);
      expect(bank.sent).toEqual([undefined, bank.minted[0], bank.minted[0], bank.minted[1]]);
      expect(notAcceptedWarnings(refused)).toEqual([]);
      expect(existsSync(refusedPath())).toBe(false);
      expectNoTokenLogged([first, refused, cold, warm]);
    });

    it('never retires a token the bank accepts', async () => {
      const entry = bank.customer();
      await importOnce(FIRST, entry);
      bank.refuseCodeRequests();

      const warm = [await importOnce(FIRST, entry), await importOnce(FIRST, entry)];

      expect(warm.map((run) => run.smsCount)).toEqual([0, 0]);
      expect(bank.sent).toEqual([undefined, bank.minted[0], bank.minted[0]]);
      expect(existsSync(refusedPath())).toBe(false);
      expect(storedTokens(store.tokensPath)[keyOf(FIRST)]?.token).toBe(bank.minted[0]);
    });
  });
});
