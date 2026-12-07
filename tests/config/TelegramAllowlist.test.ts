import { describe, expect, it } from 'vitest';

import {
  allowedUserIdsProblem, validateAllowedUserIds,
} from '../../src/Config/Validators/TelegramAllowlist.js';
import { isFail, isSuccess } from '../../src/Types/Index.js';

const NOT_A_LIST = 'Telegram allowedUserIds must be a list of numeric user ids';

/** Entries that are not a positive safe-integer user id, as a number or as plain digits. */
const BAD_ENTRIES: readonly unknown[] = [
  0, -5, 1.5, 1e20, '0', '-5', '1.5', '1e3', '0123', ' 111', '111 ', '', '@alice',
  '9007199254740992', '12345678901234567', [111], ['111'], {}, null, true,
];

describe('allowedUserIdsProblem', () => {
  it.each([
    { name: 'an absent list', ids: undefined },
    { name: 'an empty list', ids: [] },
    { name: 'numbers and digit strings', ids: [111, '222', 9_007_199_254_740_991, '1234567890123456'] },
  ])('accepts $name', ({ ids }) => {
    expect(allowedUserIdsProblem(ids)).toBe(false);
  });

  it.each([
    { name: 'text', ids: '111' },
    { name: 'a number', ids: 111 },
    { name: 'an object', ids: {} },
    { name: 'null', ids: null },
  ])('rejects $name in place of a list', ({ ids }) => {
    expect(allowedUserIdsProblem(ids)).toBe(NOT_A_LIST);
  });

  it.each(BAD_ENTRIES.map((entry) => ({ entry })))('names the bad entry $entry by its position', ({ entry }) => {
    expect(allowedUserIdsProblem([111, entry])).toBe('Telegram allowedUserIds entry 2 is not a numeric user id');
  });

  it.each([
    { name: 'a repeated number', ids: [111, 222, 111] },
    { name: 'a number repeated as text', ids: [111, 222, '111'] },
    { name: 'text repeated as a number', ids: ['111', 222, 111] },
  ])('rejects $name', ({ ids }) => {
    expect(allowedUserIdsProblem(ids)).toBe('Telegram allowedUserIds entry 3 repeats an earlier entry');
  });

  it('never echoes a rejected entry', () => {
    const problem = allowedUserIdsProblem([111, '@private_handle']);

    expect(typeof problem).toBe('string');
    expect(problem).not.toContain('private_handle');
  });
});

describe('validateAllowedUserIds', () => {
  it('succeeds for a valid list', () => {
    expect(isSuccess(validateAllowedUserIds([111, '222']))).toBe(true);
  });

  it('fails with the problem for a malformed list', () => {
    const result = validateAllowedUserIds([111, '111']);

    expect(isFail(result) && result.message).toBe('Telegram allowedUserIds entry 2 repeats an earlier entry');
  });
});
