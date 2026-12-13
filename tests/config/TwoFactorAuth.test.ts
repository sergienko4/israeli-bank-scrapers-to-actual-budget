/**
 * The twoFactorAuth rule at both config gates: boot (`validateBank`) and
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

const CHECK = 'bank.discount.twoFactorAuth';

/**
 * Builds the message both gates give for a refused value.
 * @param shown - The type of the refused value, the only part of it shown.
 * @returns The expected message.
 */
function refusal(shown: string): string {
  return `discount: "twoFactorAuth" must be true or false. Got: ${shown}`;
}

/**
 * Builds a valid discount config that differs only in twoFactorAuth.
 * @param twoFactorAuth - The value under test, possibly malformed.
 * @returns The config.
 */
function bankWith(twoFactorAuth: unknown): IBankConfig {
  return { ...fakeBankConfig(), twoFactorAuth } as IBankConfig;
}

/**
 * Runs the offline checks and keeps the twoFactorAuth results.
 * @param config - The discount config to check.
 * @returns The results tagged with the twoFactorAuth check.
 */
function offlineResults(config: IBankConfig): IValidationResult[] {
  return checkBanksOffline({ discount: config }).filter((result) => result.check === CHECK);
}

describe('twoFactorAuth at boot and in --validate', () => {
  it.each([
    { value: 'true', shown: 'string' },
    { value: 'false', shown: 'string' },
    { value: '', shown: 'string' },
    { value: 1, shown: 'number' },
    { value: 0, shown: 'number' },
    { value: [], shown: 'object' },
    { value: {}, shown: 'object' },
  ])('refuses $value at both gates with one message that shows only $shown', ({ value, shown }) => {
    const config = bankWith(value);

    const boot = validateBank('discount', config);

    expect(isFail(boot) && boot.message).toBe(refusal(shown));
    expect(offlineResults(config)).toEqual([{ status: 'fail', check: CHECK, message: refusal(shown) }]);
  });

  it.each([true, false])('accepts %s at both gates', (value) => {
    const config = bankWith(value);

    const boot = validateBank('discount', config);

    expect(isSuccess(boot)).toBe(true);
    expect(offlineResults(config)).toEqual([
      { status: 'pass', check: CHECK, message: 'discount: twoFactorAuth valid' },
    ]);
  });

  it.each([undefined, null])('accepts %s as off, with no offline result', (value) => {
    const config = bankWith(value);

    const boot = validateBank('discount', config);

    expect(isSuccess(boot)).toBe(true);
    expect(offlineResults(config)).toEqual([]);
  });

  it('in --validate, reports a bad twoFactorTimeout and a bad twoFactorAuth, timeout first', () => {
    const config = { ...bankWith('false'), twoFactorTimeout: 0 };

    const settings = checkBanksOffline({ discount: config })
      .filter((result) => result.check.startsWith('bank.discount.twoFactor'));

    expect(settings.map(({ status, check }) => ({ status, check }))).toEqual([
      { status: 'fail', check: 'bank.discount.twoFactorTimeout' },
      { status: 'fail', check: CHECK },
    ]);
  });
});
