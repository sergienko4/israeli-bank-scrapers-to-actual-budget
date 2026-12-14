/**
 * Every synchronous child process in the E2E suite has a deadline.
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
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const E2E = join(import.meta.dirname, 'e2e');
const SYNC_CALLS = new Set(['execFileSync', 'execSync', 'spawnSync']);

/** One synchronous child-process call found in the E2E suite. */
interface ISyncCall {
  readonly file: string;
  readonly location: string;
  readonly timed: boolean;
}

/**
 * Reports whether a call starts a synchronous child process.
 * @param call - A call expression.
 * @returns True for a call to execSync, execFileSync or spawnSync by name.
 */
function isSyncCall(call: ts.CallExpression): boolean {
  return ts.isIdentifier(call.expression) && SYNC_CALLS.has(call.expression.text);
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
 * Reports whether a call argument is an object literal that sets a deadline.
 * @param argument - A call argument.
 * @returns True when one of its properties sets a deadline.
 */
function setsTimeout(argument: ts.Expression): boolean {
  return ts.isObjectLiteralExpression(argument) && argument.properties.some((option) => setsDeadline(option));
}

/**
 * Finds the synchronous child-process calls in one file.
 * @param path - Path of the file, relative to tests/e2e.
 * @returns Each call's file and line, and whether it sets a timeout.
 */
function syncCallsIn(path: string): ISyncCall[] {
  const source = ts.createSourceFile(path, readFileSync(join(E2E, path), 'utf8'), ts.ScriptTarget.Latest, true);
  const calls: ISyncCall[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isSyncCall(node)) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      const timed = node.arguments.some((argument) => setsTimeout(argument));
      calls.push({ file: path, location: `${path}:${String(line)}`, timed });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}

/**
 * Finds the synchronous child-process calls under tests/e2e.
 * @returns Each call's file and line, and whether it sets a timeout.
 */
function syncCalls(): ISyncCall[] {
  return readdirSync(E2E, { encoding: 'utf8', recursive: true })
    .filter((path) => path.endsWith('.ts'))
    .flatMap((path) => syncCallsIn(path));
}

describe('synchronous child processes in the E2E suite', () => {
  it('finds the calls in the shared Docker helpers', () => {
    const files = new Set(syncCalls().map((call) => call.file));

    expect([...files]).toEqual(expect.arrayContaining(
      ['actualServerRunner.ts', 'dockerRunner.ts', 'portalDockerRunner.ts'].map((name) => join('helpers', name)),
    ));
  });

  it('gives each call a timeout, so a stalled command fails the run instead of hanging it', () => {
    expect(syncCalls().filter((call) => !call.timed).map((call) => call.location)).toEqual([]);
  });
});
