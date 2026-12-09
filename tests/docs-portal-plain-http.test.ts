/**
 * Keeps the portal guide honest about plain HTTP.
 *
 * The portal itself speaks plain HTTP; only a TLS reverse proxy in front of
 * it adds HTTPS. So every section of the guide that has the reader listen on
 * all interfaces must say the traffic is plain HTTP and link the HTTPS guide,
 * where the reader acts on it. The HTTPS guide is the remedy, so its own
 * sections are exempt. tests/docs-links.test.ts checks that the link's
 * fragment names a real heading.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const GUIDE = fileURLToPath(new URL('../docs/configuration/portal.md', import.meta.url));
const HTTPS_GUIDE_HEADING = '## Expose over HTTPS';
const HTTPS_GUIDE_LINK =
  'https://github.com/sergienko4/israeli-bank-scrapers-to-actual-budget/blob/main/docs/configuration/portal.md#expose-over-https';
const ALL_INTERFACES = /(?<![\d.])0\.0\.0\.0(?![\d./])/;
const PLAIN_HTTP = /plain HTTP/i;
const SECTION_START = /^(?=#{2,3} )/m;

/**
 * Lists the level-2 and level-3 sections that mention listening on all
 * interfaces, skipping the HTTPS guide and its subsections.
 * @param markdown - The portal guide.
 * @returns Each matching section, heading line first.
 */
function sectionsOnAllInterfaces(markdown: string): readonly string[] {
  let inHttpsGuide = false;
  const matching: string[] = [];
  for (const section of markdown.split(SECTION_START)) {
    if (section.startsWith('## ')) inHttpsGuide = section.startsWith(HTTPS_GUIDE_HEADING);
    if (!inHttpsGuide && ALL_INTERFACES.test(section)) matching.push(section);
  }
  return matching;
}

/**
 * Reports whether a section says the portal is plain HTTP and links the
 * HTTPS guide.
 * @param section - One section of the portal guide.
 * @returns True when both the warning and the link are present.
 */
function warnsOfPlainHttp(section: string): boolean {
  return PLAIN_HTTP.test(section) && section.includes(HTTPS_GUIDE_LINK);
}

/**
 * Reads a section's heading line.
 * @param section - One section of the portal guide.
 * @returns The heading line.
 */
function headingOf(section: string): string {
  return section.split('\n', 1)[0] ?? section;
}

describe('portal guide: plain HTTP', () => {
  it('warns of plain HTTP and links the HTTPS guide wherever it listens on all interfaces', () => {
    const sections = sectionsOnAllInterfaces(readFileSync(GUIDE, 'utf8'));
    const unwarned = sections.filter((section) => !warnsOfPlainHttp(section)).map(headingOf);

    expect(sections.length).toBeGreaterThan(0);
    expect(unwarned).toEqual([]);
  });
});
