import { Minimatch } from 'minimatch';
import { beforeAll, describe, expect, it } from 'vitest';

import { load } from '../config/typedoc-minimatch.mjs';

/** The method TypeDoc calls, which minimatch 11 no longer declares. */
interface IFolderMatcher {
  /** Tells whether a folder can still lead to a match. */
  matchOne: (pathParts: string[]) => boolean;
}

/**
 * Asks the question TypeDoc asks about every folder it finds.
 *
 * @param pattern The glob pattern TypeDoc was given.
 * @param folder The absolute folder path.
 * @returns True when TypeDoc would look inside the folder.
 */
function looksInside(pattern: string, folder: string): boolean {
  const matcher = new Minimatch(pattern) as unknown as IFolderMatcher;
  return matcher.matchOne(folder.split('/'));
}

// `npm run docs:check` covers the real TypeDoc run, but config/typedoc.json has
// no braces, no `!` and no path at the top of a drive. Only this covers those.
describe('typedoc-minimatch plugin', () => {
  beforeAll(() => {
    load();
  });

  it.each([
    { name: 'a folder on the way to a match', pattern: '/repo/src/**/*.ts', folder: '/repo', expected: true },
    { name: 'a folder below a globstar', pattern: '/repo/src/**/*.ts', folder: '/repo/src/Utils', expected: true },
    { name: 'a folder that leads nowhere', pattern: '/repo/src/**/*.ts', folder: '/repo/docs', expected: false },
    { name: 'the second brace alternative', pattern: '/repo/{src,tests}/*.ts', folder: '/repo/tests', expected: true },
    { name: 'a negated pattern, a match', pattern: '!/repo/src/*.ts', folder: '/repo/src', expected: true },
    { name: 'a negated pattern, no match', pattern: '!/repo/src/*.ts', folder: '/repo/docs', expected: false },
    { name: 'a folder at the top of a drive', pattern: 'C:/docs/*/*.ts', folder: 'C://docs', expected: true },
  ])('answers $expected for $name', ({ pattern, folder, expected }) => {
    expect(looksInside(pattern, folder)).toBe(expected);
  });
});
