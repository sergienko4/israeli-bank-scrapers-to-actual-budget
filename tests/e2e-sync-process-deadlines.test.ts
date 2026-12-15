/**
 * Every synchronous child process in the E2E suite has a deadline, and every
 * detached container it starts has a name.
 *
 * A synchronous child process blocks the Vitest worker, and a hook or test
 * timeout cannot interrupt it, so a command that stops answering, such as a
 * stalled Docker daemon, would hang the run instead of failing it. This reads
 * the syntax tree of every TypeScript file under tests/e2e: each call to
 * execSync, execFileSync or spawnSync, by name, must pass an options object
 * literal that sets timeout to something other than the literal 0, null or
 * undefined, which turn the deadline off. Options held in a variable are not
 * read, so such a call counts as having no deadline; a shorthand `{ timeout }`
 * is trusted. A call through a namespace (cp.spawnSync) is out of scope.
 *
 * A deadline can fire after Docker started a detached container but before
 * the CLI printed its id. So each argument list that starts with 'run' (or
 * 'container', 'run') and detaches (-d, a short-flag bundle such as -dit, or
 * --detach) must also name the container, which lets the caller remove it
 * after a start that failed or timed out. A docker command passed as one
 * string, as execSync takes it, is not split into words, so it is not read.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const E2E = join(import.meta.dirname, 'e2e');
const SYNC_CALLS = new Set(['execFileSync', 'execSync', 'spawnSync']);

/** One node a rule applies to, found in the E2E suite. */
interface IFinding {
  readonly file: string;
  readonly location: string;
  readonly meetsRule: boolean;
}

/**
 * Checks every node a rule applies to, in every TypeScript file under tests/e2e.
 * @param appliesTo - Picks the nodes the rule applies to.
 * @param meetsRule - Reports whether a picked node meets the rule.
 * @returns Each picked node's file and line, and whether it meets the rule.
 */
function check<T extends ts.Node>(appliesTo: (node: ts.Node) => node is T, meetsRule: (node: T) => boolean): IFinding[] {
  return readdirSync(E2E, { encoding: 'utf8', recursive: true }).filter((path) => path.endsWith('.ts')).flatMap((path) => {
    const source = ts.createSourceFile(path, readFileSync(join(E2E, path), 'utf8'), ts.ScriptTarget.Latest, true);
    const findings: IFinding[] = [];
    const visit = (node: ts.Node): void => {
      if (appliesTo(node)) {
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        findings.push({ file: path, location: `${path}:${String(line)}`, meetsRule: meetsRule(node) });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return findings;
  });
}

/**
 * Lists where a rule is not met.
 * @param findings - The nodes a rule applies to.
 * @returns The file and line of each node that does not meet it.
 */
function unmet(findings: IFinding[]): string[] {
  return findings.filter((finding) => !finding.meetsRule).map((finding) => finding.location);
}

/**
 * Reports whether a node is a call that starts a synchronous child process.
 * @param node - A syntax node.
 * @returns True for a call to execSync, execFileSync or spawnSync by name.
 */
function isSyncCall(node: ts.Node): node is ts.CallExpression {
  return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && SYNC_CALLS.has(node.expression.text);
}

/**
 * Reports whether an options property sets a deadline.
 * @param option - A property of an options object literal.
 * @returns True for `timeout: 30_000` or `{ timeout }`; false for `timeout: 0`, `null` or `undefined`, which turn it off.
 */
function setsDeadline(option: ts.ObjectLiteralElementLike): boolean {
  if (ts.isShorthandPropertyAssignment(option)) return option.name.text === 'timeout';
  if (!ts.isPropertyAssignment(option) || !ts.isIdentifier(option.name) || option.name.text !== 'timeout') return false;
  const value = option.initializer;
  const isZero = ts.isNumericLiteral(value) && Number(value.text) === 0;
  const isUnset = value.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(value) && value.text === 'undefined');
  return !isZero && !isUnset;
}

/**
 * Reports whether a call passes an options object literal that sets a deadline.
 * @param call - A call that starts a synchronous child process.
 * @returns True when one of its arguments is such an object.
 */
function setsTimeout(call: ts.CallExpression): boolean {
  return call.arguments.some((argument) => ts.isObjectLiteralExpression(argument)
    && argument.properties.some((option) => setsDeadline(option)));
}

/**
 * Reads the word an array element contributes: a string or template literal's text, or, for a
 * template with substitutions, the text before the first one; '' for any other element.
 * @param element - An array literal element.
 * @returns The element's leading literal text.
 */
function wordOf(element: ts.Expression): string {
  if (ts.isStringLiteralLike(element)) return element.text;
  return ts.isTemplateExpression(element) ? element.head.text : '';
}

/**
 * Lists the words of an array literal, one per element.
 * @param array - An array literal.
 * @returns Each element's leading literal text.
 */
function wordsOf(array: ts.ArrayLiteralExpression): string[] {
  return array.elements.map((element) => wordOf(element));
}

/**
 * Reports whether a docker run argument may detach the container. Over-matching (--detach=false)
 * only asks for a container name, which is harmless.
 * @param word - One argument.
 * @returns True for -d, a short-flag bundle holding d (such as -dit), or any --detach form.
 */
function detaches(word: string): boolean {
  if (word === '--detach' || word.startsWith('--detach=')) return true;
  return /^-[a-z]+$/i.test(word) && word.includes('d');
}

/**
 * Reports whether a node is the argument list of a detached docker run.
 * @param node - A syntax node.
 * @returns True for an array literal that starts with 'run' or 'container', 'run' and detaches.
 */
function isDetachedRun(node: ts.Node): node is ts.ArrayLiteralExpression {
  if (!ts.isArrayLiteralExpression(node)) return false;
  const words = wordsOf(node);
  const runs = words[0] === 'run' || (words[0] === 'container' && words[1] === 'run');
  return runs && words.some((word) => detaches(word));
}

/**
 * Reports whether a docker run argument list names its container.
 * @param run - The argument list of a detached docker run.
 * @returns True when it holds '--name' or '--name=…', also as a template literal.
 */
function namesContainer(run: ts.ArrayLiteralExpression): boolean {
  return wordsOf(run).some((word) => word === '--name' || word.startsWith('--name='));
}

describe('synchronous child processes in the E2E suite', () => {
  it('finds the calls in the shared Docker helpers', () => {
    const files = new Set(check(isSyncCall, setsTimeout).map((call) => call.file));

    expect([...files]).toEqual(expect.arrayContaining(
      ['actualServerRunner.ts', 'dockerRunner.ts', 'portalDockerRunner.ts'].map((name) => join('helpers', name)),
    ));
  });

  it('gives each call a timeout, so a stalled command fails the run instead of hanging it', () => {
    expect(unmet(check(isSyncCall, setsTimeout))).toEqual([]);
  });
});

describe('detached containers in the E2E suite', () => {
  it('finds the detached starts in the Actual server and portal helpers', () => {
    const files = new Set(check(isDetachedRun, namesContainer).map((run) => run.file));

    expect([...files]).toEqual(expect.arrayContaining(
      ['actualServerRunner.ts', 'portalDockerRunner.ts'].map((name) => join('helpers', name)),
    ));
  });

  it('names each container before it starts, so a start that fails or times out can be removed', () => {
    expect(unmet(check(isDetachedRun, namesContainer))).toEqual([]);
  });
});
