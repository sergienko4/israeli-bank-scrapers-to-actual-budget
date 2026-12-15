/**
 * The bank date rules (`daysBack`, `startDate`, and the bank entry they live
 * in) at both config gates: boot (`validateBank`) and `--validate`
 * (`checkBanksOffline`). The portal shows both gates' problems as one list, so
 * each refused value must get the same message from both, and no message may
 * repeat text from the config. The examples users copy (config.json.example
 * and the docs) must keep passing the rules as time goes by.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { validateBank } from '../../src/Config/ConfigLoaderValidator.js';
import { bankDatesProblem } from '../../src/Config/Validators/BankDateValidators.js';
import { checkBanksOffline } from '../../src/Config/Validators/BanksOfflineChecker.js';
import type { IValidationResult } from '../../src/Config/Validators/ValidationResult.js';
import type { IBankConfig } from '../../src/Types/Index.js';
import { isFail, isSuccess } from '../../src/Types/Index.js';
import { guidancePages, readRepoFile } from '../helpers/docsMarkdown.js';
import { fakeBankConfig } from '../helpers/factories.js';

const CHECK = 'bank.discount.dates';
const DAY_MS = 86_400_000;

/** A startDate set to a calendar date in a JSON example. */
const FIXED_START_DATE = /"startDate"\s*:\s*"\d{4}-\d{2}-\d{2}"/;

/**
 * Reads the bank entries of config.json.example.
 * @returns The example's banks by name.
 */
function exampleBanks(): Record<string, IBankConfig> {
  const example = JSON.parse(readRepoFile('config.json.example')) as {
    banks: Record<string, IBankConfig>;
  };
  return example.banks;
}

/**
 * Builds the message both gates give for a refused daysBack.
 * @param shown - What the message shows of the value: a number, null, or its type.
 * @returns The expected message.
 */
function daysBackRefusal(shown: string): string {
  return `discount: "daysBack" must be an integer between 1 and 30. Got: ${shown}`;
}

/**
 * Builds a valid discount config whose only date settings are the given ones.
 * @param dates - The daysBack and/or startDate under test, possibly malformed.
 * @returns The config.
 */
function bankWith(dates: { daysBack?: unknown; startDate?: unknown }): IBankConfig {
  return { ...fakeBankConfig({ daysBack: undefined }), ...dates } as IBankConfig;
}

/**
 * Gives the UTC calendar date a number of days before now, as YYYY-MM-DD.
 * @param days - How many days back.
 * @returns The date text.
 */
function utcDaysAgo(days: number): string {
  return new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Runs the offline checks and keeps the date results.
 * @param config - The discount config to check.
 * @returns The results tagged with the date check.
 */
function offlineDates(config: IBankConfig): IValidationResult[] {
  return checkBanksOffline({ discount: config }).filter((result) => result.check === CHECK);
}

describe('bank date settings at boot and in --validate', () => {
  it.each([
    { daysBack: 50, shown: '50' },
    { daysBack: 0, shown: '0' },
    { daysBack: -1, shown: '-1' },
    { daysBack: 2.5, shown: '2.5' },
    { daysBack: '7', shown: 'string' },
    { daysBack: 'hunter2', shown: 'string' },
    { daysBack: null, shown: 'null' },
    { daysBack: true, shown: 'boolean' },
    { daysBack: {}, shown: 'object' },
  ])('refuses daysBack $daysBack at both gates, showing only $shown', ({ daysBack, shown }) => {
    const config = bankWith({ daysBack });

    const boot = validateBank('discount', config);

    expect(isFail(boot) && boot.message).toBe(daysBackRefusal(shown));
    expect(offlineDates(config)).toEqual([
      { status: 'fail', check: CHECK, message: daysBackRefusal(shown) },
    ]);
  });

  it.each([
    { startDate: '2000-01-01', message: 'discount: startDate too old (>1 year). Got: 2000-01-01' },
    {
      startDate: '2999-01-01',
      message: 'startDate cannot be in the future for discount. Got: 2999-01-01',
    },
    // V8 reads text in parentheses as a comment, so this parses as a date.
    {
      startDate: '2000-01-01 00:00:00 UTC (hunter2)',
      message: 'discount: startDate too old (>1 year). Got: 2000-01-01',
    },
    {
      startDate: '2999-01-01T00:00:00Z',
      message: 'startDate cannot be in the future for discount. Got: 2999-01-01',
    },
    { startDate: 'not-a-date', message: 'Invalid startDate for discount. Use YYYY-MM-DD' },
    { startDate: {}, message: 'Invalid startDate for discount. Use YYYY-MM-DD' },
    // `new Date` throws on an object whose toString is not a function.
    {
      startDate: { toString: 'hunter2' } as unknown,
      message: 'Invalid startDate for discount. Use YYYY-MM-DD',
    },
  ])('refuses startDate $startDate at both gates with one message', ({ startDate, message }) => {
    const config = bankWith({ startDate });

    const boot = validateBank('discount', config);

    expect(isFail(boot) && boot.message).toBe(message);
    expect(offlineDates(config)).toEqual([{ status: 'fail', check: CHECK, message }]);
  });

  it.each([
    {
      label: 'both settings',
      dates: { daysBack: 7, startDate: utcDaysAgo(30) },
      message: 'discount: cannot use both "startDate" and "daysBack". Choose one.',
    },
    {
      label: 'daysBack 0 with a startDate',
      dates: { daysBack: 0, startDate: utcDaysAgo(30) },
      message: daysBackRefusal('0'),
    },
  ])('refuses $label at both gates with the boot message', ({ dates, message }) => {
    const config = bankWith(dates);

    const boot = validateBank('discount', config);

    expect(isFail(boot) && boot.message).toBe(message);
    expect(offlineDates(config)).toEqual([{ status: 'fail', check: CHECK, message }]);
  });

  it.each([
    { label: 'daysBack 1', dates: { daysBack: 1 } },
    { label: 'daysBack 30', dates: { daysBack: 30 } },
    { label: 'a startDate of today (UTC)', dates: { startDate: utcDaysAgo(0) } },
    { label: 'a startDate 300 days back', dates: { startDate: utcDaysAgo(300) } },
  ])('accepts $label at both gates', ({ dates }) => {
    const config = bankWith(dates);

    const boot = validateBank('discount', config);

    expect(isSuccess(boot)).toBe(true);
    expect(offlineDates(config)).toEqual([
      { status: 'pass', check: CHECK, message: 'discount: date config valid' },
    ]);
  });

  it.each([
    { label: 'neither setting', dates: {} },
    { label: 'an empty startDate', dates: { startDate: '' } },
  ])('accepts $label at boot, with the one-year warning in --validate', ({ dates }) => {
    const config = bankWith(dates);

    const boot = validateBank('discount', config);

    expect(isSuccess(boot)).toBe(true);
    expect(offlineDates(config)).toEqual([{
      status: 'warn',
      check: CHECK,
      message: 'discount: no daysBack/startDate set — will fetch ~1 year of history',
    }]);
  });

  it.each([null, 'abc', 5])('refuses a bank entry of %s at both gates with one message', (entry) => {
    const config = entry as unknown as IBankConfig;
    const message = 'discount: config must be a non-null object';

    const boot = validateBank('discount', config);
    const offline = checkBanksOffline({ discount: config });

    expect(isFail(boot) && boot.message).toBe(message);
    expect(offline).toEqual([
      { status: 'pass', check: 'bank.discount', message: 'Bank "discount" — known institution' },
      { status: 'fail', check: 'bank.discount', message },
    ]);
  });
});

describe('date examples users copy', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([0, 730])('keeps every bank in config.json.example valid %i days from now', (days) => {
    const at = Date.now() + days * DAY_MS;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(at);

    const problems = Object.entries(exampleBanks())
      .map(([name, bank]) => bankDatesProblem(name, bank))
      .filter((problem) => problem !== false);

    expect(problems).toEqual([]);
  });

  it('shows no fixed startDate in the docs, since every fixed date ages past the one-year limit', () => {
    const fixed = guidancePages().flatMap((page) => readRepoFile(page)
      .split('\n')
      .flatMap((text, index) => (FIXED_START_DATE.test(text) ? [`${page}:${String(index + 1)}`] : [])));

    expect(fixed).toEqual([]);
  });
});
