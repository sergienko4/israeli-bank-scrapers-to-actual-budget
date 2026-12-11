/**
 * Guards the least-privilege deployment guidance.
 *
 * The image runs as a non-root user and ships no browser, and the Docker E2E
 * suites run it with every Linux capability dropped. Guidance that adds a
 * capability (SYS_ADMIN was once advised for a browser sandbox) hands any
 * in-container compromise near-root power for nothing, and a browser-profile
 * mount keeps a folder the importer never reads. No file users copy a
 * deployment from may bring either back.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/** Repository root, resolved from this test file. */
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Folders whose every page is deployment guidance. */
const GUIDANCE_DIRS = ['docs/deployment', 'docs/getting-started'];

/** Other files users copy a run command, compose block or release note from. */
const GUIDANCE_FILES = [
  'README.md', 'README.docker-hub.md', 'docs/SECURITY.md', 'docs/troubleshooting.md',
  'docker-compose.yml', 'docker-compose.vm.yml', '.github/workflows/release.yml',
];

/**
 * A capability grant in docker run, Compose, Kubernetes or Helm syntax, in any
 * letter case: an added capability, a privileged container, or SYS_ADMIN itself.
 */
const CAPABILITY_GRANT =
  /--cap-add|\bcap_add\b|--privileged\b|\bprivileged\s*:\s*true\b|^\s*add\s*:|\bcapabilities\b.*\badd\b|SYS_ADMIN/i;

/** The browser profile folder the HTTP-only importer no longer uses. */
const BROWSER_PROFILE_FOLDER = /chrome-data/;

/**
 * Lists every guidance file, relative to the repository root.
 * @returns Paths of the guidance files and pages.
 */
function guidanceFiles(): string[] {
  const pages = GUIDANCE_DIRS.flatMap((dir) => readdirSync(join(REPO_ROOT, dir))
    .filter((name) => name.endsWith('.md'))
    .map((name) => `${dir}/${name}`));
  return [...GUIDANCE_FILES, ...pages];
}

/**
 * Finds the guidance lines that match a pattern.
 * @param pattern - Pattern tested against each line.
 * @returns One `file:line: text` entry per matching line.
 */
function matchingLines(pattern: RegExp): string[] {
  return guidanceFiles().flatMap((file) => readFileSync(join(REPO_ROOT, file), 'utf8')
    .split('\n')
    .map((text, index) => ({ text, line: index + 1 }))
    .filter(({ text }) => pattern.test(text))
    .map(({ text, line }) => `${file}:${String(line)}: ${text.trim()}`));
}

describe('least-privilege deployment guidance', () => {
  it.each([
    'docker run --privileged sergienko4/israeli-bank-importer:latest',
    '    privileged: true',
    'securityContext: { capabilities: { drop: [ALL], add: [NET_ADMIN] } }',
    '--set securityContext.capabilities.add[0]=sys_admin',
  ])('recognises the grant in %s', (line) => {
    expect(CAPABILITY_GRANT.test(line)).toBe(true);
  });

  it('grants the container no Linux capability', () => {
    expect(matchingLines(CAPABILITY_GRANT)).toEqual([]);
  });

  it('mounts no browser profile folder', () => {
    expect(matchingLines(BROWSER_PROFILE_FOLDER)).toEqual([]);
  });
});
