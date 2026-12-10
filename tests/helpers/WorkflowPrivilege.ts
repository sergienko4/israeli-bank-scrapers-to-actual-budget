/**
 * Guards the privilege split of the workflows against accidental edits.
 *
 * A privileged job holds a release or deploy credential: a `${{ }}`
 * expression in it or in the workflow env names RELEASE_TOKEN, GIST_SECRET or
 * DOCKERHUB_TOKEN (in any case), or reads the `secrets` context other than by
 * one name (an index, `secrets.*`, or the whole context); or it passes
 * `secrets: inherit`, or holds `write-all` or `write` on `contents`,
 * `id-token`, `packages` or `pages`, at job or workflow level. Such
 * a job, and every local action it runs, may name a package tool (npm, npx,
 * node, yarn, pnpm, corepack, bun or deno, in any case, including within a
 * name such as `node_modules` or `NODE_OPTIONS`, in a run script, a shell or
 * an env variable's name or value) in two forms only:
 * - `npm update`, `npm install` or `npm audit fix` with `--package-lock-only`
 *   and `--ignore-scripts`, where every other word is `--save-exact`,
 *   `--no-audit`, `--no-fund`, `--min-release-age=<days>`,
 *   `--min-release-age-exclude=<registry package name>` or a registry
 *   package name with an optional version, other than `true` or `false`,
 *   which npm reads as a flag's value; and
 * - `node` on a repository `.mjs` file under `scripts/` or `config/` whose
 *   imports reach only `node:` built-ins other than `node:module`, and other
 *   repository `.mjs` files that do the same. The script is named from
 *   `$GITHUB_WORKSPACE`, or relative to it when nothing in the step can move
 *   it elsewhere: no `working-directory`, and no `cd`, `pushd`, `popd`, `-C`
 *   or `--chdir` in the script. Imports are read with the TypeScript parser:
 *   `import`, `export … from`, `import()`, and direct calls to `require` or
 *   `getBuiltinModule`, by name or as a property such as `module.require`,
 *   in any parentheses. Any other use of those names, such as `.call` or a
 *   copy under another name, counts as a computed import. Node reads an
 *   import as a URL, so a local import must name the same file read as a
 *   URL and as a path: a `%` escape, `?`, `#`, backslash, tab or line break
 *   that changes the file refuses it.
 * A mention inside a word of an allowed form, such as `@types/node` or
 * `scripts/node.mjs`, is part of that form. Files under any `node_modules`
 * folder are package code, never the repository's own. Remote actions must
 * be on an allow-list, local actions must be composite, and a privileged job
 * may not call a reusable workflow, run in a container or start service
 * containers.
 *
 * Run scripts are read as bash reads them on Ubuntu, so a privileged job
 * must run on a runner whose label starts with `ubuntu-` and holds no
 * expression, and any `shell:` other than `bash` is refused: Windows runs
 * PowerShell by default, and Windows and macOS match file names in any case.
 * A `runs-on:` of exactly one matrix value, `${{ matrix.<key> }}`, is read
 * through the job's matrix as written: every value it lists or includes under
 * any spelling of that key (Actions reads keys in any case) must be such a
 * label, and a matrix, list or entry read from an expression, or a strategy,
 * matrix or entry key that is one (such as `${{ insert }}`), is refused.
 *
 * It reads text, not bash, so it allows only what reads the same to both.
 * An allowed form must start a command (a line, or after an unescaped `;`,
 * `&`, `|` or `(` outside a redirection such as `>|` or `>&`, behind only
 * `!`, `{` and reserved words such as `if`)
 * and be plain words separated by spaces or tabs, up to a line end, `;`,
 * `&` other than `&>`, `|`, `)` or a `#` that starts a word. Only its
 * script path may be double-quoted: any other quote, a backslash, a `$`
 * other than the workspace's, a backtick, a glued `#`, a carriage return or
 * another kind of space refuses it. Every other mention counts once quotes,
 * a `$` before a quote and backslashes are removed, so a mention in a
 * comment or a message counts too: reword it. Continued lines are read as
 * bash joins them, and again left apart after a `#` on their line, in case
 * it starts a comment; a finding in either reading counts. A `$'…'` string
 * with an octal, hex, Unicode or control escape is refused, as it can spell
 * a name. Out of scope by design: indirection (a variable or any other
 * expansion, what a substitution prints, a `${{ }}` expression, `eval`, a
 * nested shell or heredoc, an executable script file, brace or glob
 * expansion, a symbolic link, a redefined `GITHUB_WORKSPACE`), code a script
 * loads or starts through other runtime interfaces (child processes,
 * workers, `vm`, `process.dlopen`), npm or node configuration files, package
 * tools of other languages such as pip, what an allowed remote action does
 * inside, and what a downloaded artifact holds.
 * The job split keeps package code away from the credentials; this check
 * keeps an edit from undoing it by accident.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import ts from 'typescript';
import { parse } from 'yaml';

/**
 * A `${{ }}` expression; a quoted `}}` inside it does not end it. A quoted
 * string may not end right before another quote, so `''` is read one way
 * only, as an escaped quote, and the match takes linear time.
 */
const EXPRESSION = /\$\{\{(?:'(?:[^']|'')*'(?!')|[^'}]|\}(?!\}))*\}\}/g;

/** In an expression: a guarded secret by name, or a read of the `secrets` context other than by one name. */
const PRIVILEGED_SECRET = /\bsecrets\b(?:\s*\.\s*(?:RELEASE_TOKEN|GIST_SECRET|DOCKERHUB_TOKEN)\b|(?!\s*\.\s*[a-z_]))/i;

/** Token scopes whose `write` lets a job push code, publish packages, request an OIDC token or deploy Pages. */
const GUARDED_SCOPES = new Set(['contents', 'id-token', 'packages', 'pages']);

/** A package tool's name, alone or leading a name such as `node_modules`. */
const TOOL = /(?<![\w.-])(?:npm|npx|node|yarn|pnpm|corepack|bun|deno)(?![a-z0-9-])/i;

/** A line continuation: an odd run of backslashes before a line feed. The pairs before the last backslash stay. */
const CONTINUATION = /(?<!\\)((?:\\\\)*)\\\n/g;

/** What a mention is read without: quotes, a `$` before a quote, and backslashes. */
const QUOTING = /\$?['"]|\\/g;

/** A command, from the tool's name to a line end, `;`, `&` other than `&>`, `|`, `)` or a `#` that starts a word. */
const COMMAND = /^(?:[^\n;&|)#]|&(?=>)|(?<![ \t])#)*/;

/** What may stand before a command on its line, after the last operator: `!`, `{` and reserved words. */
const COMMAND_START = /^[ \t]*(?:(?:!|\{|if|then|else|elif|do|while|until|time)[ \t]+)*$/;

/** Text ending in an operator character that is escaped, or that belongs to a redirection such as `>|`, `>&` or `<&`. */
const NOT_AN_OPERATOR = /\\.$|[<>][&|]$/;

/** The body of an ANSI-C string, `$'…'`, read from every `$'` so a stray quote cannot pair it wrongly. */
const ANSI_C = /\$'(?=((?:[^'\\]|\\[^])*)')/g;

/** An escape that can spell a letter in an ANSI-C string: octal, hex, Unicode or control. */
const SPELLING_ESCAPE = /\\[0-7xuUc]/;

/** An npm command that may only read registry metadata into the lockfile. */
const LOCKFILE_ONLY = /^npm[ \t]+(?:update|install|audit[ \t]+fix)(?:[ \t]+|$)/;

/** Flags a lockfile-only npm command may carry. */
const NPM_FLAGS = new Set(['--package-lock-only', '--ignore-scripts', '--save-exact', '--no-audit', '--no-fund']);

/** The release-age window in whole days, or a registry package exempt from it. */
const AGE_FLAG = /^--min-release-age(?:=\d+|-exclude=(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*)$/;

/** A registry package name, scoped or not, with an optional version. */
const PACKAGE_SPEC = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?:@[\w.^~*+-]+)?$/i;

/** A word npm takes as the value of the flag before it. */
const FLAG_VALUE = /^(?:true|false)$/i;

/** `node` on a repository script, from the workspace or the working folder; only the path may be double-quoted. */
const LOCAL_SCRIPT = /^node[ \t]+(")?(\$GITHUB_WORKSPACE\/|\$\{GITHUB_WORKSPACE\}\/)?((?:scripts|config)\/[\w./-]+\.mjs)\1(?=[ \t\n;&|)]|$)/;

/** A word in a run script that can change its working folder. */
const CHANGES_DIRECTORY = /(?:^|[\s;&|()`{])(?:(?:cd|pushd|popd)(?![\w.-])|-C|--chdir)/m;

/** Names of functions that load a module. */
const LOADERS = new Set(['require', 'getBuiltinModule']);

/** A `runs-on:` that is one matrix value and nothing more; group 1 is its key. */
const MATRIX_RUNNER = /^\$\{\{\s*matrix\.([A-Za-z_][\w-]*)\s*\}\}$/;

/** Remote actions a privileged job may run. */
const ALLOWED_ACTIONS = new Set([
  'actions/checkout',
  'actions/deploy-pages',
  'actions/download-artifact',
  'actions/setup-node',
  'actions/upload-artifact',
  'anchore/sbom-action',
  'docker/build-push-action',
  'docker/login-action',
  'docker/metadata-action',
  'docker/setup-buildx-action',
  'googleapis/release-please-action',
  'peter-evans/dockerhub-description',
  'schneegans/dynamic-badges-action',
  'softprops/action-gh-release',
]);

/** Default settings of a workflow or job. */
interface IDefaults {
  readonly run?: { readonly shell?: unknown; readonly 'working-directory'?: unknown };
}

/** Fields of a workflow or action step the guard reads. */
interface IStep {
  readonly run?: unknown;
  readonly shell?: unknown;
  readonly uses?: unknown;
  readonly env?: unknown;
  readonly 'working-directory'?: unknown;
}

/** Fields of a workflow job the guard reads. */
interface IJob {
  readonly uses?: unknown;
  readonly 'runs-on'?: unknown;
  readonly strategy?: unknown;
  readonly container?: unknown;
  readonly services?: unknown;
  readonly secrets?: unknown;
  readonly permissions?: unknown;
  readonly env?: unknown;
  readonly defaults?: IDefaults;
  readonly steps?: readonly IStep[];
}

/** Fields of a workflow the guard reads. */
interface IWorkflow {
  readonly env?: unknown;
  readonly permissions?: unknown;
  readonly defaults?: IDefaults;
  readonly jobs?: Readonly<Record<string, IJob>>;
}

/** Fields of an action definition the guard reads. */
interface IAction {
  readonly runs?: { readonly using?: unknown; readonly steps?: readonly IStep[] };
}

/** The repository being read, and the files one walk has already read. */
interface IScope {
  readonly root: string;
  readonly seen: Set<string>;
}

/** A privileged job's scope, and whether its defaults set a working folder. */
interface IJobScope extends IScope {
  readonly moved: boolean;
}

/** An allowed form at a command's start: how long it is, and what its script imports. */
interface IAllowedForm {
  readonly length: number;
  readonly findings: readonly string[];
}

/**
 * Lists what can run package code in each privileged job of a repository.
 * @param root - Repository root.
 * @returns Each privileged job as `file:job`, with its findings; a clean job has none.
 */
export function privilegeFindings(root: string): Readonly<Record<string, readonly string[]>> {
  const names = readdirSync(join(root, '.github/workflows')).filter((name) => /\.ya?ml$/.test(name));
  return Object.fromEntries(names.flatMap((name) => workflowFindings(root, name)));
}

/**
 * Lists the findings of each privileged job in one workflow.
 * @param root - Repository root.
 * @param name - Workflow file name.
 * @returns `file:job` with its findings, for each privileged job.
 */
function workflowFindings(root: string, name: string): [string, string[]][] {
  const workflow = parse(readFileSync(join(root, '.github/workflows', name), 'utf8')) as IWorkflow;
  return Object.entries(workflow.jobs ?? {})
    .filter(([, job]) => isPrivileged(workflow, job))
    .map(([id, job]) => [`${name}:${id}`, jobFindings(root, workflow, job)]);
}

/**
 * Reports whether a job holds a release or deploy credential.
 * @param workflow - The job's workflow.
 * @param job - Workflow job.
 * @returns Whether it can read a guarded secret or write a guarded scope.
 */
function isPrivileged(workflow: IWorkflow, job: IJob): boolean {
  return (
    stringsOf([workflow.env, job]).some(readsGuardedSecret) ||
    job.secrets === 'inherit' ||
    writesGuardedScope(workflow.permissions) ||
    writesGuardedScope(job.permissions)
  );
}

/**
 * Reports whether a string's `${{ }}` expressions can read a guarded secret.
 * @param text - A string from the workflow.
 * @returns Whether an expression names a guarded secret or reads the `secrets` context other than by one name.
 */
function readsGuardedSecret(text: string): boolean {
  return (text.match(EXPRESSION) ?? []).some((expression) => PRIVILEGED_SECRET.test(expression));
}

/**
 * Collects every string in a parsed YAML value: its keys and its leaves.
 * @param value - Parsed YAML value.
 * @returns Each string as written, so an expression over several lines stays whole.
 */
function stringsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) => [key, ...stringsOf(item)]);
}

/**
 * Reports whether a permissions setting grants `write` on a guarded scope.
 * @param permissions - A `permissions:` value.
 * @returns Whether it is `write-all` or writes contents, id-token, packages or pages.
 */
function writesGuardedScope(permissions: unknown): boolean {
  if (permissions === 'write-all') return true;
  if (!isRecord(permissions)) return false;
  return Object.entries(permissions).some(([scope, access]) => GUARDED_SCOPES.has(scope) && access === 'write');
}

/**
 * Lists what in a privileged job can run package code.
 * @param root - Repository root.
 * @param workflow - The job's workflow.
 * @param job - Workflow job.
 * @returns The job's findings.
 */
function jobFindings(root: string, workflow: IWorkflow, job: IJob): string[] {
  if (typeof job.uses === 'string') return [`calls ${job.uses}`];
  const moved = [workflow.defaults, job.defaults].some((defaults) => defaults?.run?.['working-directory'] !== undefined);
  const scope = { root, seen: new Set<string>(), moved };
  return [
    ...runnerFindings(job),
    ...containerFindings(job),
    ...envFindings(workflow.env, job.env),
    ...shellFindings(workflow.defaults?.run?.shell, job.defaults?.run?.shell),
    ...(job.steps ?? []).flatMap((step) => stepFindings(scope, step)),
  ];
}

/**
 * Names a runner other than Ubuntu, where run scripts no longer read as the
 * guard reads them: Windows runs PowerShell by default, and Windows and
 * macOS match file names in any case.
 * @param job - Workflow job.
 * @returns A finding unless every runner the job can run on is a plain `ubuntu-` label.
 */
function runnerFindings(job: IJob): string[] {
  const labels = runnerLabels(job['runs-on'], job.strategy);
  if (labels.length > 0 && labels.every(isUbuntuLabel)) return [];
  return [`runs on ${described(job['runs-on'] ?? null)}`];
}

/**
 * Reports whether a runner value is an Ubuntu label as written, with no
 * expression in it that could name another runner.
 * @param label - A runner value.
 * @returns Whether it is a string that starts with `ubuntu-` and holds no `${{`.
 */
function isUbuntuLabel(label: unknown): boolean {
  return typeof label === 'string' && label.startsWith('ubuntu-') && !label.includes('${{');
}

/**
 * Lists what a job can run on: its `runs-on:` value, or, when that is one
 * matrix value, each value the matrix as written lists or includes for its
 * key. Actions reads keys in any case, so every spelling of a key counts.
 * @param runsOn - The job's `runs-on:` value.
 * @param strategy - The job's `strategy:` value.
 * @returns The runner values; none when the matrix, a list or an entry is read from an expression, or a key is one.
 */
function runnerLabels(runsOn: unknown, strategy: unknown): unknown[] {
  const key = typeof runsOn === 'string' ? MATRIX_RUNNER.exec(runsOn)?.[1] : undefined;
  if (key === undefined) return [runsOn];
  const matrix = isRecord(strategy) ? strategy.matrix : undefined;
  if (!isRecord(strategy) || !isRecord(matrix) || hasExpressionKey([strategy, matrix])) return [];
  const lists = valuesFor(matrix, key);
  const includes = valuesFor(matrix, 'include');
  if (![...lists, ...includes].every((value) => Array.isArray(value))) return [];
  const entries = includes.flat();
  if (!entries.every(isRecord) || hasExpressionKey(entries)) return [];
  return [...lists.flat(), ...entries.flatMap((entry) => valuesFor(entry, key))];
}

/**
 * Reports whether a mapping has a key Actions evaluates, such as
 * `${{ insert }}`, which can add keys the guard cannot read as written.
 * @param mappings - Parsed YAML mappings.
 * @returns Whether any key of any of them holds an expression.
 */
function hasExpressionKey(mappings: readonly Readonly<Record<string, unknown>>[]): boolean {
  return mappings.some((mapping) => Object.keys(mapping).some((name) => name.includes('${{')));
}

/**
 * Reads what a mapping holds under a key in any case, as Actions reads it.
 * @param mapping - Parsed YAML mapping.
 * @param key - Key to read.
 * @returns The value under each spelling of the key.
 */
function valuesFor(mapping: Readonly<Record<string, unknown>>, key: string): unknown[] {
  return Object.entries(mapping)
    .filter(([name]) => name.toLowerCase() === key.toLowerCase())
    .map(([, value]) => value);
}

/**
 * Reports whether a parsed YAML value is a mapping.
 * @param value - Parsed YAML value.
 * @returns Whether it is an object other than an array.
 */
function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Spells a workflow value for a finding.
 * @param value - A `shell:` or `runs-on:` value, other than `undefined`.
 * @returns The value if it is a string, else its JSON.
 */
function described(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/**
 * Names the containers of a job, whose image, env and options the guard
 * cannot read.
 * @param job - Workflow job.
 * @returns A finding for a job container, and one for service containers.
 */
function containerFindings(job: IJob): string[] {
  return [
    ...(job.container === undefined ? [] : ['runs in a container']),
    ...(job.services === undefined ? [] : ['starts service containers']),
  ];
}

/**
 * Names each env variable that names a package tool, such as `NODE_OPTIONS`
 * or a `PATH` that holds `node_modules`.
 * @param envs - `env:` maps.
 * @returns One finding per such variable.
 */
function envFindings(...envs: unknown[]): string[] {
  const entries = envs.flatMap((env) => (typeof env === 'object' && env !== null ? Object.entries(env) : []));
  const named = entries.filter(([name, value]) => TOOL.test(name) || TOOL.test(String(value)));
  return named.map(([name]) => `env ${name}`);
}

/**
 * Names each shell other than bash, the one shell the guard reads, such as
 * `node {0}`, `sh` or `pwsh`.
 * @param shells - `shell:` values, `undefined` where unset.
 * @returns One finding per shell other than `bash`.
 */
function shellFindings(...shells: unknown[]): string[] {
  const others = shells.filter((shell) => shell !== undefined && shell !== 'bash');
  return others.map((shell) => `shell ${described(shell)}`);
}

/**
 * Lists what in one step can run package code.
 * @param scope - Repository, the actions this job has already read, and whether its defaults set a working folder.
 * @param step - Workflow or action step.
 * @returns The step's findings.
 */
function stepFindings(scope: IJobScope, step: IStep): string[] {
  const moved = scope.moved || step['working-directory'] !== undefined;
  return [
    ...envFindings(step.env),
    ...shellFindings(step.shell),
    ...(typeof step.run === 'string' ? runFindings(scope.root, step.run, moved) : []),
    ...(typeof step.uses === 'string' ? usesFindings(scope, step.uses) : []),
  ];
}

/**
 * Lists what in a run script can run package code. Continued lines are read
 * twice: joined as bash joins them, and left apart after a `#` on their line,
 * in case it starts a comment. A finding in either reading counts.
 * @param root - Repository root.
 * @param run - The `run:` script.
 * @param moved - Whether the step sets a working folder.
 * @returns Each mention that is not an allowed form, what an allowed script imports, and each spelling escape.
 */
function runFindings(root: string, run: string, moved: boolean): string[] {
  const joined = run.replace(CONTINUATION, '$1');
  const commented = run.replace(CONTINUATION, (match: string, pairs: string, at: number) =>
    run.slice(run.lastIndexOf('\n', at) + 1, at).includes('#') ? match : pairs,
  );
  const elsewhere = moved || [joined, commented].some((text) => CHANGES_DIRECTORY.test(text.replace(QUOTING, '')));
  const first = readingFindings(root, joined, elsewhere);
  const second = readingFindings(root, commented, elsewhere);
  return [...first, ...second.filter((finding) => !first.includes(finding))];
}

/**
 * Lists what one reading of a run script can run: allowed forms are judged
 * where they start a command, then left out, and every other mention counts.
 * @param root - Repository root.
 * @param text - The script, its continued lines read one way.
 * @param elsewhere - Whether the script may run outside the workspace root, so only a workspace path names a repository file.
 * @returns What allowed scripts import, each spelling escape, then each other mention.
 */
function readingFindings(root: string, text: string, elsewhere: boolean): string[] {
  const findings: string[] = [];
  let rest = text;
  for (const { index } of text.matchAll(new RegExp(TOOL.source, 'gi'))) {
    const form = startsCommand(text, index) ? allowedForm(root, text.slice(index), elsewhere) : undefined;
    if (form === undefined) continue;
    findings.push(...form.findings);
    rest = rest.slice(0, index) + ' '.repeat(form.length) + rest.slice(index + form.length);
  }
  return [...findings, ...escapeFindings(text), ...mentionFindings(rest)];
}

/**
 * Reports whether a mention starts a command: after its line's start, or
 * its line's last operator if that is neither escaped nor part of a
 * redirection, only `!`, `{` and reserved words come before it.
 * @param text - One reading of a run script.
 * @param index - Where the mention starts.
 * @returns Whether bash would run the mention as a command.
 */
function startsCommand(text: string, index: number): boolean {
  const line = text.slice(text.lastIndexOf('\n', index - 1) + 1, index);
  const cut = Math.max(...[';', '&', '|', '('].map((operator) => line.lastIndexOf(operator)));
  return !NOT_AN_OPERATOR.test(line.slice(0, cut + 1)) && COMMAND_START.test(line.slice(cut + 1));
}

/**
 * Judges a command that starts with a package tool's name against the allowed forms.
 * @param root - Repository root.
 * @param command - The script, from the tool's name on.
 * @param elsewhere - Whether the script may run outside the workspace root, so only a workspace path names a repository file.
 * @returns The allowed form's length and what its script imports, or undefined when it is none.
 */
function allowedForm(root: string, command: string, elsewhere: boolean): IAllowedForm | undefined {
  const span = COMMAND.exec(command)?.[0] ?? '';
  if (isLockfileOnly(span)) return { length: span.length, findings: [] };
  const [match = '', , workspace, script = ''] = LOCAL_SCRIPT.exec(command) ?? [];
  const path = posix.normalize(script);
  const anchored = workspace !== undefined || !elsewhere;
  if (match === '' || !anchored || !/^(?:scripts|config)\//.test(path) || !isOwnFile(path)) return undefined;
  return { length: match.length, findings: importFindings({ root, seen: new Set() }, path) };
}

/**
 * Reports whether an npm command can only write the lockfile from metadata.
 * @param command - The command, from `npm` to its end.
 * @returns Whether it is an allowed lockfile-only command, every word of which is known.
 */
function isLockfileOnly(command: string): boolean {
  const verb = LOCKFILE_ONLY.exec(command)?.[0];
  if (verb === undefined) return false;
  const words = command.slice(verb.length).split(/[ \t]+/).filter((word) => word !== '');
  const known = words.every(
    (word) => !FLAG_VALUE.test(word) && (NPM_FLAGS.has(word) || AGE_FLAG.test(word) || PACKAGE_SPEC.test(word)),
  );
  return known && words.includes('--package-lock-only') && words.includes('--ignore-scripts');
}

/**
 * Names each ANSI-C string whose escapes can spell a name, such as `$'\x6e'pm`.
 * @param text - One reading of a run script.
 * @returns One finding per such string; `$'\t'` and other escapes that spell no letter pass.
 */
function escapeFindings(text: string): string[] {
  const bodies = [...text.matchAll(ANSI_C)].map(([, body = '']) => body);
  return bodies.filter((body) => SPELLING_ESCAPE.test(body.replace(/\\\\/g, ''))).map((body) => `escapes in $'${body}'`);
}

/**
 * Names each mention left once quotes, a `$` before a quote and backslashes are removed.
 * @param text - One reading of a run script, its allowed forms blanked.
 * @returns Each mention, up to the end of its command.
 */
function mentionFindings(text: string): string[] {
  const plain = text.replace(QUOTING, '');
  return [...plain.matchAll(new RegExp(TOOL.source, 'gi'))].map(({ index }) => display(plain.slice(index)));
}

/**
 * Shows a mention as one line.
 * @param command - The script, from the mention on.
 * @returns The mention's command, its words separated by single spaces.
 */
function display(command: string): string {
  return (COMMAND.exec(command)?.[0] ?? '').split(/[ \t]+/).filter((word) => word !== '').join(' ');
}

/**
 * Reports whether a path is the repository's own file rather than package code.
 * @param path - Normalised repository-relative path.
 * @returns Whether it stays in the repository and outside every `node_modules` folder.
 */
function isOwnFile(path: string): boolean {
  return path !== '..' && !path.startsWith('../') && !path.split('/').includes('node_modules');
}

/**
 * Walks a script's imports and names each one that is not allowed.
 * @param scope - Repository and the files this walk has already read.
 * @param file - Normalised repository-relative path of the script.
 * @returns One finding per import that is neither a `node:` built-in nor a clean local file.
 */
function importFindings(scope: IScope, file: string): string[] {
  if (scope.seen.has(file)) return [];
  scope.seen.add(file);
  if (!isFile(join(scope.root, file))) return [`${file} does not exist`];
  const specifiers = specifiersOf(readFileSync(join(scope.root, file), 'utf8'));
  return specifiers.flatMap((specifier) => specifierFindings(scope, file, specifier));
}

/**
 * Judges one import of a script.
 * @param scope - Repository and the files this walk has already read.
 * @param file - The importing script.
 * @param specifier - What it imports; empty when computed at run time.
 * @returns Nothing for an allowed import; else why it is not.
 */
function specifierFindings(scope: IScope, file: string, specifier: string): string[] {
  if (specifier === '') return [`${file} imports a computed specifier`];
  if (specifier.startsWith('node:') && specifier !== 'node:module') return [];
  const target = posix.normalize(posix.join(posix.dirname(file), specifier));
  const local = /^\.\.?\/.*\.mjs$/.test(specifier) && isOwnFile(target) && loadsNamedFile(file, specifier, target);
  return local ? importFindings(scope, target) : [`${file} imports ${specifier}`];
}

/**
 * Reports whether node loads the file an import's text names. Node reads it
 * as a URL on a Linux runner, where a `%` escape decodes (`%2e%2e` is `..`),
 * a `?` or `#` ends the path, a backslash is a slash, and a tab or line
 * break is dropped. It is read in two checkouts, as an import that climbs
 * out of the repository cannot name the same file in both.
 * @param file - Normalised repository-relative path of the importing script.
 * @param specifier - What it imports.
 * @param target - The file its text names, normalised and repository-relative.
 * @returns Whether node loads that file in both checkouts.
 */
function loadsNamedFile(file: string, specifier: string, target: string): boolean {
  return ['/a', '/b'].every((checkout) => fileNodeLoads(`${checkout}/${file}`, specifier) === `${checkout}/${target}`);
}

/**
 * Resolves an import as node does on a Linux runner.
 * @param script - Absolute path of the importing script.
 * @param specifier - What it imports.
 * @returns The absolute path of the file node loads; empty when none.
 */
function fileNodeLoads(script: string, specifier: string): string {
  try {
    return fileURLToPath(new URL(specifier, pathToFileURL(script, { windows: false })), { windows: false });
  } catch {
    return '';
  }
}

/**
 * Lists what a script loads: static and dynamic imports, re-exports and loader calls.
 * @param text - Script source.
 * @returns Each specifier; an empty one stands for a specifier computed at run time.
 */
function specifiersOf(text: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const loaded = loadedBy(node);
    if (loaded !== undefined) found.push(loaded);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('script.mjs', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS));
  return found;
}

/**
 * Reads what one syntax node loads. A loader's name used other than in a
 * direct call, such as through `.call` or a copy, loads a computed specifier.
 * @param node - Syntax node.
 * @returns The specifier, empty when computed, or undefined when the node loads nothing.
 */
function loadedBy(node: ts.Node): string | undefined {
  if (ts.isImportDeclaration(node)) return literalText(node.moduleSpecifier);
  if (ts.isExportDeclaration(node)) return node.moduleSpecifier && literalText(node.moduleSpecifier);
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) return literalText(node.arguments[0]);
  if (!((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && LOADERS.has(node.text))) return undefined;
  const call = callOf(node);
  return call === undefined ? '' : literalText(call.arguments[0]);
}

/**
 * Finds the call that calls a loader's name directly: by name, as a property
 * or a quoted property, in any parentheses.
 * @param name - A loader's name in the syntax tree.
 * @returns The call, or undefined when the name is used any other way.
 */
function callOf(name: ts.Node): ts.CallExpression | undefined {
  const holder = name.parent;
  const property = ts.isPropertyAccessExpression(holder) && holder.name === name;
  const quoted = ts.isElementAccessExpression(holder) && holder.argumentExpression === name;
  let callee: ts.Node = property || quoted ? holder : name;
  while (ts.isParenthesizedExpression(callee.parent)) callee = callee.parent;
  return ts.isCallExpression(callee.parent) && callee.parent.expression === callee ? callee.parent : undefined;
}

/**
 * Reads a string literal.
 * @param node - Syntax node, if any.
 * @returns Its text, or empty when it is not a string literal.
 */
function literalText(node: ts.Node | undefined): string {
  return node !== undefined && ts.isStringLiteralLike(node) ? node.text : '';
}

/**
 * Lists what a step's `uses:` can run.
 * @param scope - Repository and the actions this job has already read.
 * @param uses - The `uses:` value.
 * @returns Nothing for an allowed remote action; else why not, or what a local action runs.
 */
function usesFindings(scope: IJobScope, uses: string): string[] {
  if (uses.startsWith('./')) return localActionFindings(scope, posix.normalize(uses).replace(/\/+$/, ''));
  return ALLOWED_ACTIONS.has(uses.replace(/@.*$/, '')) ? [] : [`uses ${uses}`];
}

/**
 * Lists what a local action can run, through every step it holds.
 * @param scope - Repository and the actions this job has already read.
 * @param path - Normalised repository-relative path of the action.
 * @returns Each finding of its steps, prefixed with the action's path.
 */
function localActionFindings(scope: IJobScope, path: string): string[] {
  if (!isOwnFile(path)) return [`${path} is outside the repository`];
  if (scope.seen.has(path)) return [];
  scope.seen.add(path);
  const file = ['action.yml', 'action.yaml'].map((name) => posix.join(path, name)).find((candidate) => isFile(join(scope.root, candidate)));
  if (file === undefined) return [`${path} has no action.yml`];
  const action = parse(readFileSync(join(scope.root, file), 'utf8')) as IAction;
  const using = action.runs?.using;
  if (using !== 'composite') return [`${path} runs ${typeof using === 'string' ? using : 'nothing'}`];
  return (action.runs?.steps ?? []).flatMap((step) => stepFindings(scope, step)).map((finding) => `${path}: ${finding}`);
}

/**
 * Reports whether a path names a regular file.
 * @param path - Absolute path.
 * @returns Whether a file is there.
 */
function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
}
