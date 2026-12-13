/**
 * The twoFactorTimeout rule at both config gates: boot (`validateBank`) and
 * `--validate` (`checkBanksOffline`). The portal shows both gates' problems
 * as one list, so each refused value must get the same message from both.
 */
import { describe, expect, it } from 'vitest';

import { validateBank } from '../../src/Config/ConfigLoaderValidator.js';
import { checkBanksOffline } from '../../src/Config/Validators/BanksOfflineChecker.js';
import type { IValidationResult } from '../../src/Config/Validators/ValidationResult.js';
import type { IBankConfig } from '../../src/Types/Index.js';
import { isFail, isSuccess } from '../../src/Types/Index.js';
import { fakeBankConfig } from '../helpers/factories.js';

const CHECK = 'bank.discount.twoFactorTimeout';

/**
 * Builds the message both gates give for a refused value.
 * @param shown - What the message shows of the value: the number, or the type.
 * @returns The expected message.
 */
function refusal(shown: string): string {
  return `discount: "twoFactorTimeout" must be an integer between 1 and 600. Got: ${shown}`;
}

/**
 * Builds a valid discount config that differs only in twoFactorTimeout.
 * @param twoFactorTimeout - The value under test, possibly malformed.
 * @returns The config.
 */
function bankWith(twoFactorTimeout: unknown): IBankConfig {
  return { ...fakeBankConfig(), twoFactorTimeout } as IBankConfig;
}

/**
 * Runs the offline checks and keeps the twoFactorTimeout results.
 * @param config - The discount config to check.
 * @returns The results tagged with the twoFactorTimeout check.
 */
function offlineResults(config: IBankConfig): IValidationResult[] {
  return checkBanksOffline({ discount: config }).filter((result) => result.check === CHECK);
}

describe('twoFactorTimeout at boot and in --validate', () => {
  it.each([
    { value: 0, shown: '0' },
    { value: -5, shown: '-5' },
    { value: 601, shown: '601' },
    { value: 2.5, shown: '2.5' },
    { value: Infinity, shown: 'Infinity' },
    { value: Number.NaN, shown: 'NaN' },
    { value: '300', shown: 'string' },
    { value: 'abc', shown: 'string' },
    { value: true, shown: 'boolean' },
    { value: [], shown: 'object' },
    { value: {}, shown: 'object' },
  ])('refuses $value at both gates with one message that shows only $shown', ({ value, shown }) => {
    const config = bankWith(value);

    const boot = validateBank('discount', config);

    expect(isFail(boot) && boot.message).toBe(refusal(shown));
    expect(offlineResults(config)).toEqual([{ status: 'fail', check: CHECK, message: refusal(shown) }]);
  });

  it.each([1, 300, 600])('accepts %d at both gates', (value) => {
    const config = bankWith(value);

    const boot = validateBank('discount', config);

    expect(isSuccess(boot)).toBe(true);
    expect(offlineResults(config)).toEqual([
      { status: 'pass', check: CHECK, message: 'discount: twoFactorTimeout valid' },
    ]);
  });

  it.each([undefined, null])('accepts %s as the 300-second default, with no offline result', (value) => {
    const config = bankWith(value);

    const boot = validateBank('discount', config);

    expect(isSuccess(boot)).toBe(true);
    expect(offlineResults(config)).toEqual([]);
  });
});
