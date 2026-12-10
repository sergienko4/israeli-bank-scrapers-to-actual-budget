/**
 * Keeps every place that offers 0.0.0.0 honest about plain HTTP.
 *
 * The portal itself speaks plain HTTP; only a TLS reverse proxy in front of
 * it adds HTTPS. Listening on all interfaces therefore sends the password,
 * the session cookie and typed secrets across the network unencrypted. So
 * wherever the reader is offered 0.0.0.0 (the portal guide, the reference
 * notes in config.json.example, the portal's field help and the Compose
 * sample) the same text must say so. Sections of the guide must also link its
 * HTTPS guide, which is the remedy and is therefore exempt itself.
 * tests/docs-links.test.ts checks that the link's fragment names a real
 * heading, and tests/portal/PortalBootWarnings.test.ts pins the same caveat
 * in the warning logged when the portal binds beyond loopback.
 */

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { CONFIG_MANIFEST } from '../src/Config/ConfigManifest.js';

const ROOT = new URL('../', import.meta.url);
const HTTPS_GUIDE_HEADING = '## Expose over HTTPS';
const HTTPS_GUIDE_LINK =
  'https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/portal.md#expose-over-https';
const ALL_INTERFACES = /(?<![\d.])0\.0\.0\.0(?!\.?\d|\/)/;
const PLAIN_HTTP = /plain\s+HTTP/i;
const SECTION_START = /^(?=#{2,3} )/m;
const BLANK_LINE = /\r?\n[ \t]*\r?\n/;

/** Where, outside the portal guide, a reader is offered 0.0.0.0. */
type Source = readonly [name: string, textsOf: () => readonly string[]];

/**
 * Reads a file of this repository as text.
 * @param path - Path relative to the repository root.
 * @returns The file's contents.
 */
function readRepoFile(path: string): string {
  return readFileSync(new URL(path, ROOT), 'utf8');
}

/**
 * Reads a section's heading line.
 * @param section - One section of the portal guide.
 * @returns The heading line.
 */
function headingOf(section: string): string {
  return section.split('\n', 1)[0] ?? section;
}

/**
 * Lists the level-2 and level-3 sections of the portal guide that offer
 * 0.0.0.0, skipping the HTTPS guide and its subsections.
 * @returns Each matching section, heading line first.
 */
function guideSectionsOffering(): readonly string[] {
  let inHttpsGuide = false;
  const offering: string[] = [];
  for (const section of readRepoFile('docs/configuration/portal.md').split(SECTION_START)) {
    if (section.startsWith('## ')) inHttpsGuide = headingOf(section).trimEnd() === HTTPS_GUIDE_HEADING;
    if (!inHttpsGuide && ALL_INTERFACES.test(section)) offering.push(section);
  }
  return offering;
}

/**
 * Lists the reference notes of config.json.example.
 * @returns Each note's text.
 */
function referenceNotes(): readonly string[] {
  const example = JSON.parse(readRepoFile('config.json.example')) as {
    readonly _reference: Readonly<Record<string, string>>;
  };
  return Object.values(example._reference);
}

/**
 * Collects the help texts of a manifest node at any depth.
 * @param node - A manifest section, a field, or a list of them.
 * @returns Every help text found.
 */
function helpTexts(node: unknown): readonly string[] {
  if (Array.isArray(node)) return node.flatMap(helpTexts);
  if (typeof node !== 'object' || node === null) return [];
  return Object.entries(node).flatMap(([key, value]) =>
    key === 'help' && typeof value === 'string' ? [value] : helpTexts(value),
  );
}

/**
 * Splits the Compose file into blocks separated by blank lines.
 * @returns Each block's text.
 */
function composeBlocks(): readonly string[] {
  return readRepoFile('docker-compose.yml').split(BLANK_LINE);
}

const SOURCES: readonly Source[] = [
  ['config.json.example reference notes', referenceNotes],
  ['portal field help', (): readonly string[] => helpTexts(CONFIG_MANIFEST)],
  ['docker-compose.yml blocks', composeBlocks],
];

describe('plain HTTP warning', () => {
  it('portal guide: every section offering 0.0.0.0 says plain HTTP and links the HTTPS guide', () => {
    const offering = guideSectionsOffering();
    const unwarned = offering
      .filter((section) => !PLAIN_HTTP.test(section) || !section.includes(HTTPS_GUIDE_LINK))
      .map(headingOf);

    expect(offering.length).toBeGreaterThan(0);
    expect(unwarned).toEqual([]);
  });

  it.each(SOURCES)('%s: every text offering 0.0.0.0 says plain HTTP', (_name, textsOf) => {
    const offering = textsOf().filter((text) => ALL_INTERFACES.test(text));
    const unwarned = offering.filter((text) => !PLAIN_HTTP.test(text));

    expect(offering.length).toBeGreaterThan(0);
    expect(unwarned).toEqual([]);
  });
});
