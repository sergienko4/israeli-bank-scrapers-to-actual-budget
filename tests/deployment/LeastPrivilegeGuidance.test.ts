/**
 * Guards least privilege in the deployment guidance and in every container the
 * repository starts or ships.
 *
 * The image runs as a non-root user and ships no browser, so it needs no Linux
 * capability. Guidance that adds one (SYS_ADMIN was once advised for a browser
 * sandbox) hands any in-container compromise near-root power for nothing, and a
 * browser-profile mount keeps a folder the importer never reads. No file users
 * copy a deployment from may bring either back. The CI runs, the Docker E2E
 * suites and the compose files start the image with every capability dropped
 * and escalation blocked, so the documented hardening stays proven.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/** The parts of a compose service this suite reads. */
interface IComposeService {
  readonly image?: string;
  readonly cap_drop?: readonly string[];
  readonly security_opt?: readonly string[];
}

/** The parts of a compose file this suite reads. */
interface IComposeFile {
  readonly services: Record<string, IComposeService>;
}

/** Repository root, resolved from this test file. */
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Folders whose every page is deployment guidance. */
const GUIDANCE_DIRS = ['docs/deployment', 'docs/getting-started'];

/** Other files users copy a run command, compose block or release note from. */
const GUIDANCE_FILES = [
  'README.md', 'README.docker-hub.md', 'docs/SECURITY.md', 'docs/troubleshooting.md',
  'docker-compose.yml', 'docker-compose.vm.yml', '.github/workflows/release.yml',
];

/** Folders whose workflows and E2E helpers start the image with docker run. */
const RUNNER_DIRS = ['.github/workflows', 'tests/e2e', 'tests/e2e/helpers'];

/** Compose files that start the image: the shipped ones and the local E2E stack. */
const COMPOSE_FILES = [
  'docker-compose.yml', 'docker-compose.vm.yml', 'tests/e2e/local-stack/docker-compose.yml',
];

/** The image name, in every tag and registry the repository uses. */
const IMAGE_NAME = 'israeli-bank-importer';

/** A shell docker run of the image, or a docker argument list that starts a container. */
const CONTAINER_START = /docker run\b.*israeli-bank-importer|'run', '(?:--rm|-d)'/;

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

/**
 * Lists every command or docker argument list that starts a container, with
 * shell line continuations joined so a multi-line docker run reads as one.
 * @returns One `file: command` entry per container start.
 */
function containerStarts(): string[] {
  return RUNNER_DIRS.flatMap((dir) => readdirSync(join(REPO_ROOT, dir))
    .filter((name) => /\.(?:ya?ml|ts)$/.test(name))
    .flatMap((name) => readFileSync(join(REPO_ROOT, dir, name), 'utf8')
      .replaceAll(/\\\n\s*/g, ' ')
      .split('\n')
      .filter((text) => CONTAINER_START.test(text))
      .map((text) => `${dir}/${name}: ${text.trim()}`)));
}

/**
 * Tells whether a container start drops every capability and blocks escalation.
 * @param start - One `file: command` entry.
 * @returns True when the command applies both least-privilege flags.
 */
function isLeastPrivilegedStart(start: string): boolean {
  return start.includes('LEAST_PRIVILEGE_ARGS')
    || (start.includes('--cap-drop ALL') && start.includes('no-new-privileges:true'));
}

/**
 * Lists the compose services that run the image.
 * @returns One `file: service` label with its service per image service.
 */
function imageServices(): { label: string; service: IComposeService }[] {
  return COMPOSE_FILES.flatMap((file) => {
    const doc = parse(readFileSync(join(REPO_ROOT, file), 'utf8')) as IComposeFile;
    return Object.entries(doc.services)
      .filter(([, service]) => service.image?.includes(IMAGE_NAME) === true)
      .map(([name, service]) => ({ label: `${file}: ${name}`, service }));
  });
}

/**
 * Tells whether a compose service drops every capability and blocks escalation.
 * @param service - A compose service.
 * @returns True when the service sets both least-privilege options.
 */
function isLeastPrivilegedService(service: IComposeService): boolean {
  return service.cap_drop?.includes('ALL') === true
    && service.security_opt?.includes('no-new-privileges:true') === true;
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

describe('least-privilege containers', () => {
  it('starts every CI and Docker E2E container with no capability', () => {
    const starts = containerStarts();
    expect(starts.length).toBeGreaterThan(0);
    expect(starts.filter((start) => !isLeastPrivilegedStart(start))).toEqual([]);
  });

  it('runs every compose service of the image with no capability', () => {
    const services = imageServices();
    expect(services.length).toBeGreaterThan(0);
    const exposed = services.filter(({ service }) => !isLeastPrivilegedService(service));
    expect(exposed.map(({ label }) => label)).toEqual([]);
  });
});
