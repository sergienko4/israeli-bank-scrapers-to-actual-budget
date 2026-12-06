/**
 * Guards the privilege split of the workflows against accidental edits.
 *
 * A privileged job holds a release credential: a `${{ }}` expression in it
 * or in the workflow env names RELEASE_TOKEN, GIST_SECRET or DOCKERHUB_TOKEN
 * (in any case), or reads the `secrets` context other than by one name (an
 * index, `secrets.*`, or the whole context); or it passes `secrets: inherit`,
 * or holds `packages: write` or `write-all` at job or workflow level. Such
 * a job, and every local action it runs, may name a package tool (npm, npx,
 * node, yarn, pnpm, corepack, bun or deno, in any case, including within a
 * name such as `node_modules` or `NODE_OPTIONS`, in a run script, a shell or
 * an env variable's name or value) in two forms only:
 * - `npm update`, `npm install` or `npm audit fix` with `--package-lock-only`
 *   and `--ignore-scripts`, where every other word is `--save-exact`,
 *   `--no-audit`, `--no-fund` or a registry package name with an optional
 *   version, other than `true` or `false`, which npm reads as a flag's value;
 *   and
 * - `node` on a repository `.mjs` file under `scripts/` or `config/` whose
 *   imports reach only `node:` built-ins other than `node:module`, and other
 *   repository `.mjs` files that do the same. The script is named from
 *   `$GITHUB_WORKSPACE`, or relative to it when nothing in the step can move
 *   it elsewhere: no `working-directory`, and no `cd`, `pushd`, `popd`, `-C`
 *   or `--chdir` in the script. Imports are read with the TypeScript parser:
 *   `import`, `export … from`, `import()`, and direct calls to `require` or
 *   `getBuiltinModule`, by name or as a property such as `module.require`,
 *   in any parentheses. Any other use of those names, such as `.call` or a
 *   copy under another name, counts as a computed import.
 * A mention inside a word of an allowed form, such as `@types/node` or
 * `scripts/node.mjs`, is part of that form. Files under any `node_modules`
 * folder are package code, never the repository's own. Remote actions must
 * be on an allow-list, local actions must be composite, and a privileged job
 * may not call a reusable workflow.
 *
 * It reads text, not bash. Continued lines are joined, quote characters and
 * backslashes are removed, and each mention is judged on its own, up to the
 * next `;`, `&`, `|`, `)`, `#`, backtick or line end, so a mention in a
 * comment or a message counts too: reword it. Out of scope by design:
 * indirection (a variable, a `${{ }}` expression, `eval`, an executable
 * script file, brace or glob expansion, a symbolic link, a redefined
 * `GITHUB_WORKSPACE`), code a script loads or starts through other runtime
 * interfaces (child processes, workers, `vm`, `process.dlopen`), npm or node
 * configuration files, what an allowed remote action does inside, and what a
 * downloaded artifact holds. The job split
 * keeps package code away from the credentials; this check keeps an edit
 * from undoing it by accident.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';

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

/** A package tool's name, alone or leading a name such as `node_modules`. */
const TOOL = /(?<![\w.-])(?:npm|npx|node|yarn|pnpm|corepack|bun|deno)(?![a-z0-9-])/i;

/** A mention, from the tool's name to the end of its command. */
const COMMAND = /^[^\n;&|)#`]*/;

/** An npm command that may only read registry metadata into the lockfile. */
const LOCKFILE_ONLY = /^npm\s+(?:update|install|audit\s+fix)(?:\s+|$)/;

/** Flags a lockfile-only npm command may carry. */
const NPM_FLAGS = new Set(['--package-lock-only', '--ignore-scripts', '--save-exact', '--no-audit', '--no-fund']);

/** A registry package name, scoped or not, with an optional version. */
const PACKAGE_SPEC = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?:@[\w.^~*+-]+)?$/i;

/** A word npm takes as the value of the flag before it. */
const FLAG_VALUE = /^(?:true|false)$/i;

/** `node` on a repository script, from the workspace or the working folder. */
const LOCAL_SCRIPT = /^node\s+(\$\{?GITHUB_WORKSPACE\}?\/)?((?:scripts|config)\/[\w./-]+\.mjs)(?:\s|$)/;

/** A word in a run script that can change its working folder. */
const CHANGES_DIRECTORY = /(?:^|[\s;&|(`{])(?:(?:cd|pushd|popd)(?![\w.-])|-C|--chdir)/m;

/** Names of functions that load a module. */
const LOADERS = new Set(['require', 'getBuiltinModule']);

/** Remote actions a privileged job may run. */
const ALLOWED_ACTIONS = new Set([
  'actions/checkout',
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
 * Reports whether a job holds a release credential.
 * @param workflow - The job's workflow.
 * @param job - Workflow job.
 * @returns Whether it can read a guarded secret or write packages.
 */
function isPrivileged(workflow: IWorkflow, job: IJob): boolean {
  return (
    stringsOf([workflow.env, job]).some(readsGuardedSecret) ||
    job.secrets === 'inherit' ||
    writesPackages(workflow.permissions) ||
    writesPackages(job.permissions)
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
 * Reports whether a permissions setting grants `packages: write`.
 * @param permissions - A `permissions:` value.
 * @returns Whether it is `write-all` or writes packages.
 */
function writesPackages(permissions: unknown): boolean {
  if (permissions === 'write-all') return true;
  return typeof permissions === 'object' && permissions !== null && 'packages' in permissions && permissions.packages === 'write';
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
    ...envFindings(workflow.env, job.env),
    ...shellFindings(workflow.defaults?.run?.shell, job.defaults?.run?.shell),
    ...(job.steps ?? []).flatMap((step) => stepFindings(scope, step)),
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
 * Names each shell that is a package tool, such as `node {0}`.
 * @param shells - `shell:` values.
 * @returns One finding per such shell.
 */
function shellFindings(...shells: unknown[]): string[] {
  const named = shells.filter((shell): shell is string => typeof shell === 'string' && TOOL.test(shell));
  return named.map((shell) => `shell ${shell}`);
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
 * Judges every mention of a package tool in a run script on its own.
 * @param root - Repository root.
 * @param run - The `run:` script.
 * @param moved - Whether the step sets a working folder.
 * @returns Each mention that is not an allowed form, or what its script imports.
 */
function runFindings(root: string, run: string, moved: boolean): string[] {
  const text = run.replace(/\s*\\\r?\n\s*/g, ' ').replace(/['"\\]/g, '');
  const elsewhere = moved || CHANGES_DIRECTORY.test(text);
  const findings: string[] = [];
  let allowedUntil = 0;
  for (const mention of text.matchAll(new RegExp(TOOL.source, 'gi'))) {
    if (mention.index < allowedUntil) continue;
    const command = COMMAND.exec(text.slice(mention.index))?.[0].trim() ?? '';
    const found = commandFindings(root, command, elsewhere);
    findings.push(...found);
    if (found.length === 0) allowedUntil = mention.index + allowedLength(command);
  }
  return findings;
}

/**
 * Judges one command that starts with a package tool's name.
 * @param root - Repository root.
 * @param command - The command, from the tool's name on.
 * @param elsewhere - Whether the script may run outside the workspace root, so only a workspace path names a repository file.
 * @returns Nothing for an allowed form; else the command, or what its script imports.
 */
function commandFindings(root: string, command: string, elsewhere: boolean): string[] {
  if (isLockfileOnly(command)) return [];
  const [, workspace, script] = LOCAL_SCRIPT.exec(command) ?? [];
  const path = script === undefined ? '' : posix.normalize(script);
  const anchored = workspace !== undefined || !elsewhere;
  if (!anchored || !/^(?:scripts|config)\//.test(path) || !isOwnFile(path)) return [command];
  return importFindings({ root, seen: new Set() }, path);
}

/**
 * Measures the start of an allowed command whose every word was validated,
 * so a mention inside it, such as `@types/node`, is not judged again.
 * @param command - An allowed command.
 * @returns The whole length of a lockfile-only command; else the length of `node` and its script path.
 */
function allowedLength(command: string): number {
  return isLockfileOnly(command) ? command.length : (LOCAL_SCRIPT.exec(command)?.[0].length ?? 0);
}

/**
 * Reports whether an npm command can only write the lockfile from metadata.
 * @param command - The command, from `npm` on.
 * @returns Whether it is an allowed lockfile-only command, every word of which is known.
 */
function isLockfileOnly(command: string): boolean {
  const verb = LOCKFILE_ONLY.exec(command)?.[0];
  if (verb === undefined) return false;
  const words = command.slice(verb.length).split(/\s+/).filter((word) => word !== '');
  const known = words.every((word) => !FLAG_VALUE.test(word) && (NPM_FLAGS.has(word) || PACKAGE_SPEC.test(word)));
  return known && words.includes('--package-lock-only') && words.includes('--ignore-scripts');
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
  const local = /^\.\.?\/.*\.mjs$/.test(specifier) && isOwnFile(target);
  return local ? importFindings(scope, target) : [`${file} imports ${specifier}`];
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
