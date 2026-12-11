/**
 * Guards least privilege in the deployment guidance and in every container the
 * repository starts or ships.
 *
 * The image runs as a non-root user and ships no browser, so it needs no Linux
 * capability. Guidance that adds one (SYS_ADMIN was once advised for a browser
 * sandbox) hands any in-container compromise near-root power for nothing, and a
 * browser-profile mount keeps a folder the importer never reads. No file users
 * copy a deployment from, and no file that starts the image, may bring either
 * back. Every container of the image that the guidance documents, the compose
 * files define or the CI and Docker E2E suites start drops every capability,
 * blocks escalation and grants none back, so whatever users copy is hardened
 * and the documented hardening stays proven.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { parseAllDocuments } from 'yaml';

import { LEAST_PRIVILEGE_ARGS } from '../e2e/helpers/dockerRunner.js';

/** The Kubernetes security context fields this suite reads. */
interface ISecurityContext {
  readonly allowPrivilegeEscalation?: boolean;
  readonly privileged?: boolean;
  readonly capabilities?: { readonly drop?: readonly string[]; readonly add?: readonly string[] };
}

/** The parts of a compose service or Kubernetes container this suite reads. */
interface IContainerSpec {
  readonly image?: unknown;
  readonly cap_drop?: readonly string[];
  readonly cap_add?: readonly string[];
  readonly privileged?: boolean;
  readonly security_opt?: readonly string[];
  readonly securityContext?: ISecurityContext;
}

/** Repository root, resolved from this test file. */
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Root files users copy a run command or compose block from; every docs page is guidance too. */
const ROOT_GUIDES = ['README.md', 'README.docker-hub.md'];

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
 * A shell line continuation, bash `\` or PowerShell `` ` ``, with the indent
 * or blockquote marker that opens the next line.
 */
const LINE_CONTINUATION = /(?:\\| `)\n[\s>]*/g;

/** A fenced YAML block in a Markdown page, at any indent: the indent, then the body. */
const YAML_BLOCK = /^( *)```ya?ml\n([\s\S]*?)^\1```/gm;

/**
 * A capability grant in docker run, Compose, Kubernetes or Helm syntax, in any
 * letter case: an added capability, a privileged container, or SYS_ADMIN itself.
 */
const CAPABILITY_GRANT =
  /--cap-add|\bcap_add\b|--privileged\b|\bprivileged\s*:\s*true\b|^\s*add\s*:|\bcapabilities\b.*\badd\b|SYS_ADMIN/i;

/** The browser profile folder the HTTP-only importer no longer uses. */
const BROWSER_PROFILE_FOLDER = /chrome-data/;

/**
 * Lists every guidance file: the root guides and every documentation page.
 * @returns Paths relative to the repository root.
 */
function guidanceFiles(): string[] {
  const pages = readdirSync(join(REPO_ROOT, 'docs'), { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.md'))
    .map((name) => `docs/${name}`);
  return [...ROOT_GUIDES, ...pages];
}

/**
 * Reads a repository file.
 * @param file - Path relative to the repository root.
 * @returns The file's text.
 */
function readRepoFile(file: string): string {
  return readFileSync(join(REPO_ROOT, file), 'utf8');
}

/**
 * Lists the workflow and E2E files that start the image.
 * @returns Paths of the runner files, relative to the repository root.
 */
function runnerFiles(): string[] {
  return RUNNER_DIRS.flatMap((dir) => readdirSync(join(REPO_ROOT, dir))
    .filter((name) => /\.(?:ya?ml|ts)$/.test(name))
    .map((name) => `${dir}/${name}`));
}

/**
 * Lists every file the line scans read: the guidance, the compose files and
 * the runner files, so a grant cannot hide where the image is started.
 * @returns Unique paths, relative to the repository root.
 */
function scannedFiles(): string[] {
  return [...new Set([...guidanceFiles(), ...COMPOSE_FILES, ...runnerFiles()])];
}

/**
 * Finds the scanned lines that match a pattern.
 * @param pattern - Pattern tested against each line.
 * @returns One `file:line: text` entry per matching line.
 */
function matchingLines(pattern: RegExp): string[] {
  return scannedFiles().flatMap((file) => readRepoFile(file)
    .split('\n')
    .map((text, index) => ({ text, line: index + 1 }))
    .filter(({ text }) => pattern.test(text))
    .map(({ text, line }) => `${file}:${String(line)}: ${text.trim()}`));
}

/**
 * Lists every command or docker argument list that starts a container, with
 * line continuations joined so a multi-line docker run reads as one.
 * @returns One `file: command` entry per container start.
 */
function containerStarts(): string[] {
  return scannedFiles().flatMap((file) => readRepoFile(file)
    .replaceAll(LINE_CONTINUATION, ' ')
    .split('\n')
    .filter((text) => CONTAINER_START.test(text))
    .map((text) => `${file}: ${text.trim()}`));
}

/**
 * Tells whether a container start drops every capability, blocks escalation
 * and grants none back. A spread of the shared hardening counts as the
 * arguments it holds, so emptying that constant fails every start using it.
 * @param start - One `file: command` entry.
 * @param sharedArgs - The arguments a `...LEAST_PRIVILEGE_ARGS` spread passes.
 * @returns True when the start is least-privileged.
 */
function isLeastPrivilegedStart(
  start: string, sharedArgs: readonly string[] = LEAST_PRIVILEGE_ARGS,
): boolean {
  const args = start.replaceAll('...LEAST_PRIVILEGE_ARGS', sharedArgs.join(' '))
    .replaceAll(/['",]/g, ' ');
  return /--cap-drop[\s=]+ALL\b/.test(args) && args.includes('no-new-privileges:true')
    && !CAPABILITY_GRANT.test(args);
}

/**
 * Removes a fenced block's indent so its YAML parses as written.
 * @param body - The block's lines.
 * @param indent - The indent of the block's fence.
 * @returns The block's lines without the indent.
 */
function dedent(body: string, indent: string): string {
  return body.split('\n').map((line) => line.slice(indent.length)).join('\n');
}

/**
 * Lists every YAML source that may define a container of the image: each
 * compose file, and each fenced YAML block in the guidance that names it.
 * @returns One entry per source, labelled by file, or by file and fence line.
 */
function yamlSources(): { label: string; yaml: string }[] {
  const composes = COMPOSE_FILES.map((file) => ({ label: file, yaml: readRepoFile(file) }));
  const blocks = guidanceFiles().flatMap((file) => {
    const text = readRepoFile(file);
    return [...text.matchAll(YAML_BLOCK)].map((match) => ({
      label: `${file}:${String(text.slice(0, match.index).split('\n').length)}`,
      yaml: dedent(match[2], match[1]),
    }));
  });
  return [...composes, ...blocks].filter(({ yaml }) => yaml.includes(IMAGE_NAME));
}

/**
 * Collects every object in a parsed YAML tree that runs the image: compose
 * services and Kubernetes containers both name it under `image`.
 * @param node - A parsed YAML value.
 * @returns The container specs that run the image.
 */
function imageSpecs(node: unknown): IContainerSpec[] {
  if (node === null || typeof node !== 'object') return [];
  const nested = Object.values(node).flatMap(imageSpecs);
  const spec = node as IContainerSpec;
  const runsImage = typeof spec.image === 'string' && spec.image.includes(IMAGE_NAME);
  return runsImage ? [spec, ...nested] : nested;
}

/**
 * Lists every container of the image that the compose files and the guidance
 * define, failing on a YAML source that does not parse.
 * @returns One labelled spec per container.
 */
function containerSpecs(): { label: string; spec: IContainerSpec }[] {
  return yamlSources().flatMap(({ label, yaml }) => parseAllDocuments(yaml).flatMap((doc) => {
    expect(doc.errors, label).toEqual([]);
    return imageSpecs(doc.toJS()).map((spec) => ({ label, spec }));
  }));
}

/**
 * Tells whether a compose service or Kubernetes container drops every
 * capability, blocks escalation and grants none back: an added capability
 * re-adds what the drop removed, and a privileged container overrides both.
 * @param spec - A container spec that runs the image.
 * @returns True when the spec is least-privileged.
 */
function isLeastPrivilegedSpec(spec: IContainerSpec): boolean {
  const context = spec.securityContext;
  const compose = (spec.cap_drop ?? []).includes('ALL')
    && (spec.security_opt ?? []).includes('no-new-privileges:true');
  const kubernetes = (context?.capabilities?.drop ?? []).includes('ALL')
    && context?.allowPrivilegeEscalation === false;
  const added = [...(spec.cap_add ?? []), ...(context?.capabilities?.add ?? [])];
  const privileged = spec.privileged === true || context?.privileged === true;
  return (compose || kubernetes) && added.length === 0 && !privileged;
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
  it.each([
    'docker run --rm --cap-drop ALL --security-opt no-new-privileges:true --cap-add SYS_ADMIN israeli-bank-importer',
    'docker run --rm --privileged --cap-drop ALL --security-opt no-new-privileges:true israeli-bank-importer',
    "'run', '--rm', ...LEAST_PRIVILEGE_ARGS, '--cap-add', 'NET_ADMIN', DOCKER_IMAGE,",
  ])('rejects a start that grants a capability back: %s', (start) => {
    expect(isLeastPrivilegedStart(start)).toBe(false);
  });

  it('rejects a start whose shared hardening holds no arguments', () => {
    expect(isLeastPrivilegedStart("'run', '--rm', ...LEAST_PRIVILEGE_ARGS, DOCKER_IMAGE,", [])).toBe(false);
  });

  it.each([
    ['an added capability', { cap_add: ['SYS_ADMIN'] }],
    ['a privileged container', { privileged: true }],
  ])('rejects a hardened compose service that also has %s', (_grant, extra) => {
    const service = {
      image: IMAGE_NAME, cap_drop: ['ALL'], security_opt: ['no-new-privileges:true'], ...extra,
    };
    expect(isLeastPrivilegedSpec(service)).toBe(false);
  });

  it.each([
    ['an added capability', { capabilities: { drop: ['ALL'], add: ['NET_ADMIN'] } }],
    ['a privileged container', { capabilities: { drop: ['ALL'] }, privileged: true }],
  ])('rejects a hardened Kubernetes container that also has %s', (_grant, extra) => {
    const container = {
      image: IMAGE_NAME, securityContext: { allowPrivilegeEscalation: false, ...extra },
    };
    expect(isLeastPrivilegedSpec(container)).toBe(false);
  });

  it('starts every documented, CI and E2E container with no capability', () => {
    const starts = containerStarts();
    expect(starts.some((start) => start.startsWith('docs/'))).toBe(true);
    expect(starts.some((start) => start.startsWith('tests/e2e/'))).toBe(true);
    expect(starts.filter((start) => !isLeastPrivilegedStart(start))).toEqual([]);
  });

  it('defines every documented and shipped container of the image with no capability', () => {
    const specs = containerSpecs();
    expect(specs.some(({ label }) => label.startsWith('docs/'))).toBe(true);
    expect(specs.some(({ label }) => label.startsWith('tests/e2e/'))).toBe(true);
    const exposed = specs.filter(({ spec }) => !isLeastPrivilegedSpec(spec));
    expect(exposed.map(({ label }) => label)).toEqual([]);
  });
});
