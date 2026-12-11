/**
 * Guards least privilege in the deployment guidance and in every container the
 * repository starts or ships.
 *
 * The image runs as a non-root user and ships no browser, so it needs no Linux
 * capability. Guidance that adds one (SYS_ADMIN was once advised for a browser
 * sandbox) hands any in-container compromise near-root power for nothing, and a
 * browser-profile mount keeps a folder the importer never reads. No file users
 * copy a deployment from, and no file that starts the image, may bring either
 * back. Every container of the image that the guidance documents, the release
 * notes publish, the compose files define or the CI and Docker E2E suites
 * start drops every capability, blocks escalation and grants none back, so
 * whatever users copy is hardened and the documented hardening stays proven.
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

/** Text this suite scans, labelled for failure messages. */
interface ISource {
  readonly label: string;
  readonly text: string;
}

/** Repository root, resolved from this test file. */
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Root files users copy a run command or compose block from; every docs page is guidance too. */
const ROOT_GUIDES = ['README.md', 'README.docker-hub.md'];

/** The workflows folder; a workflow can also publish an example through echo. */
const WORKFLOW_DIR = '.github/workflows';

/** The workflow whose release notes publish a docker run and a compose example per version. */
const RELEASE_WORKFLOW = `${WORKFLOW_DIR}/release.yml`;

/** The release notes, labelled as the release workflow echoes them. */
const RELEASE_NOTES = `echoed by ${RELEASE_WORKFLOW}`;

/** Folders whose workflows and E2E helpers start the image with docker run. */
const RUNNER_DIRS = [WORKFLOW_DIR, 'tests/e2e', 'tests/e2e/helpers'];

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

/** A one-line shell echo of a quoted string: the quote, then the text. */
const ECHO_LINE = /^\s*echo (["'])(.*)\1\s*$/;

/** A backslash escape that a double-quoted shell string undoes. */
const SHELL_ESCAPE = /\\([\\"$`])/g;

/** A release-workflow line that hardens an example, in docker run or compose form. */
const HARDENING_LINE = /cap[-_]drop|security[-_]opt|no-new-privileges|- ALL"/;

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
 * Reads a repository file as a scan source.
 * @param file - Path relative to the repository root.
 * @returns The file's text, labelled by its path.
 */
function fileSource(file: string): ISource {
  return { label: file, text: readRepoFile(file) };
}

/**
 * Renders what a workflow prints with one-line echo commands, undoing
 * double-quote escapes and blanking every other line, so an example it
 * publishes reads as users see it, at the workflow's own line numbers.
 * @param file - The workflow's path, relative to the repository root.
 * @param workflow - The workflow's text; the committed file by default.
 * @returns The echoed text, labelled by the workflow.
 */
function echoedSource(file: string, workflow: string = readRepoFile(file)): ISource {
  const lines = workflow.split('\n').map((line) => {
    const echo = ECHO_LINE.exec(line);
    if (echo === null) return '';
    return echo[1] === '"' ? echo[2].replaceAll(SHELL_ESCAPE, '$1') : echo[2];
  });
  return { label: `echoed by ${file}`, text: lines.join('\n') };
}

/**
 * Lists what every workflow echoes, since a workflow can publish an example
 * that way, as the release notes do.
 * @returns One echoed source per workflow.
 */
function echoedSources(): ISource[] {
  return runnerFiles()
    .filter((file) => file.startsWith(`${WORKFLOW_DIR}/`))
    .map((file) => echoedSource(file));
}

/**
 * Lists the commands or docker argument lists in a source that start a
 * container, with line continuations joined so a multi-line docker run reads
 * as one.
 * @param source - The labelled text to scan.
 * @returns One `label: command` entry per container start.
 */
function startsIn(source: ISource): string[] {
  return source.text.replaceAll(LINE_CONTINUATION, ' ')
    .split('\n')
    .filter((line) => CONTAINER_START.test(line))
    .map((line) => `${source.label}: ${line.trim()}`);
}

/**
 * Lists every container start in the scanned files and in what the workflows echo.
 * @returns One `label: command` entry per container start.
 */
function containerStarts(): string[] {
  return [...scannedFiles().map(fileSource), ...echoedSources()].flatMap(startsIn);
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
 * Lists the fenced YAML blocks in a Markdown source.
 * @param source - The labelled Markdown to scan.
 * @returns One source per block, labelled by the source and the fence's line.
 */
function yamlBlocks(source: ISource): ISource[] {
  const { label, text } = source;
  return [...text.matchAll(YAML_BLOCK)].map((match) => ({
    label: `${label}:${String(text.slice(0, match.index).split('\n').length)}`,
    text: dedent(match[2], match[1]),
  }));
}

/**
 * Lists every YAML source that may define a container of the image: each
 * compose file, and each fenced YAML block that names it in the guidance or
 * in what the workflows echo.
 * @returns One labelled source per compose file or block.
 */
function yamlSources(): ISource[] {
  const pages = [...guidanceFiles().map(fileSource), ...echoedSources()];
  const sources = [...COMPOSE_FILES.map(fileSource), ...pages.flatMap(yamlBlocks)];
  return sources.filter(({ text }) => text.includes(IMAGE_NAME));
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
 * Lists every container of the image that YAML sources define, failing on a
 * source that does not parse.
 * @param sources - The YAML to read; every compose file and documented block by default.
 * @returns One labelled spec per container.
 */
function containerSpecs(
  sources: readonly ISource[] = yamlSources(),
): { label: string; spec: IContainerSpec }[] {
  return sources.flatMap(({ label, text }) => parseAllDocuments(text).flatMap((doc) => {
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

  it('starts every documented, published, CI and E2E container with no capability', () => {
    const starts = containerStarts();
    expect(starts.some((start) => start.startsWith('docs/'))).toBe(true);
    expect(starts.some((start) => start.startsWith(RELEASE_NOTES))).toBe(true);
    expect(starts.some((start) => start.startsWith('tests/e2e/'))).toBe(true);
    expect(starts.filter((start) => !isLeastPrivilegedStart(start))).toEqual([]);
  });

  it('defines every documented, published and shipped container of the image with no capability', () => {
    const specs = containerSpecs();
    expect(specs.some(({ label }) => label.startsWith('docs/'))).toBe(true);
    expect(specs.some(({ label }) => label.startsWith(RELEASE_NOTES))).toBe(true);
    expect(specs.some(({ label }) => label.startsWith('tests/e2e/'))).toBe(true);
    const exposed = specs.filter(({ spec }) => !isLeastPrivilegedSpec(spec));
    expect(exposed.map(({ label }) => label)).toEqual([]);
  });

  it('flags both release-note examples once their hardening is removed', () => {
    const unhardened = readRepoFile(RELEASE_WORKFLOW).split('\n')
      .filter((line) => !HARDENING_LINE.test(line))
      .join('\n');
    const notes = echoedSource(RELEASE_WORKFLOW, unhardened);
    const specs = containerSpecs(yamlBlocks(notes));
    expect(startsIn(notes).map((start) => isLeastPrivilegedStart(start))).toEqual([false]);
    expect(specs.map(({ spec }) => isLeastPrivilegedSpec(spec))).toEqual([false]);
  });
});
