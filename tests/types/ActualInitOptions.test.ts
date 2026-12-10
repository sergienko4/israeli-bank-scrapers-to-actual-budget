/**
 * Every Actual API connection in src/ turns the API's console logging off.
 *
 * `@actual-app/api` logs at info level unless its init call receives
 * `verbose: false`, and its reconcile step then prints each imported
 * transaction to stdout, which is the container's log. One connection that
 * skips quietInitOptions brings those lines back, so this reads the syntax
 * tree of every source file rather than trusting each caller's own test.
 *
 * An init call calls a function named init, directly or through parentheses,
 * a non-null assertion or a type assertion: by name, as a property or a
 * quoted property, or under a name that an import or a destructuring gives
 * it. Its options must be a quietInitOptions call, or a constant whose value
 * is one. Out of scope: indirect calls, such as through `.call`, `.apply` or
 * a copy of the function kept under another name. Only TypeScript files are
 * read: the JavaScript under src/ is the portal's browser code, which cannot
 * load the API.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import quietInitOptions from '../../src/Types/ActualInitOptions.js';
import { TEST_CREDENTIAL } from '../helpers/testCredentials.js';

const SRC = join(import.meta.dirname, '..', '..', 'src');
const INIT = 'init';
const BUILDER = 'quietInitOptions';

/** One init call found in the source. */
interface IInitCall {
  readonly location: string;
  readonly quiet: boolean;
}

/**
 * Lists the TypeScript files under src/ that mention init. Every init call
 * does, whether by name, as a quoted property or through a renaming.
 * @returns Absolute paths.
 */
function sourceFiles(): string[] {
  return readdirSync(SRC, { encoding: 'utf8', recursive: true })
    .filter((path) => /\.[cm]?ts$/.test(path))
    .map((path) => join(SRC, path))
    .filter((path) => /\binit\b/.test(readFileSync(path, 'utf8')));
}

/**
 * Reports whether a name is init.
 * @param node - An identifier, property name or quoted property.
 * @returns True when its text is init.
 */
function isInitName(node: ts.Node | undefined): boolean {
  return node !== undefined && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === INIT;
}

/**
 * Reports whether an import or a destructuring gives init another name.
 * @param name - The name a call calls.
 * @param checker - Resolves the name to its declaration.
 * @returns True for `import { init as name }` and `const { init: name } = …`.
 */
function renamesInit(name: ts.Identifier, checker: ts.TypeChecker): boolean {
  const declaration = checker.getSymbolAtLocation(name)?.declarations?.[0];
  return declaration !== undefined
    && (ts.isImportSpecifier(declaration) || ts.isBindingElement(declaration))
    && isInitName(declaration.propertyName);
}

/**
 * Strips what can wrap a callee without changing the function it calls:
 * parentheses, non-null assertions and type assertions.
 * @param node - A call's callee.
 * @returns The expression they wrap.
 */
function unwrapped(node: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)
    || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)
    || ts.isTypeAssertionExpression(node)
    ? unwrapped(node.expression)
    : node;
}

/**
 * Reports whether a call calls a function named init.
 * @param call - Any call in the source.
 * @param checker - Resolves a called name to its declaration.
 * @returns True for init called by name, as a property, as a quoted property or renamed.
 */
function callsInit(call: ts.CallExpression, checker: ts.TypeChecker): boolean {
  const callee = unwrapped(call.expression);
  if (ts.isPropertyAccessExpression(callee)) return isInitName(callee.name);
  if (ts.isElementAccessExpression(callee)) return isInitName(callee.argumentExpression);
  return ts.isIdentifier(callee) && (isInitName(callee) || renamesInit(callee, checker));
}

/**
 * Reports whether an expression is a quietInitOptions call.
 * @param node - An init call's options, or a constant's value.
 * @returns True for `quietInitOptions(…)`.
 */
function isQuietCall(node: ts.Node | undefined): boolean {
  return node !== undefined && ts.isCallExpression(node)
    && ts.isIdentifier(node.expression) && node.expression.text === BUILDER;
}

/**
 * Reports whether an init call's options come from quietInitOptions.
 * @param options - The call's first argument.
 * @param checker - Resolves a name to its declaration, so shadowing counts.
 * @returns True for a quietInitOptions call, or a constant whose value is one.
 */
function isQuiet(options: ts.Expression | undefined, checker: ts.TypeChecker): boolean {
  if (isQuietCall(options)) return true;
  if (options === undefined || !ts.isIdentifier(options)) return false;
  const declaration = checker.getSymbolAtLocation(options)?.valueDeclaration;
  return declaration !== undefined && ts.isVariableDeclaration(declaration)
    && (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const
    && isQuietCall(declaration.initializer);
}

/**
 * Finds the init calls in one file.
 * @param source - The file's syntax tree.
 * @param checker - Resolves names to their declarations.
 * @returns Each call's file and line, and whether its options come from quietInitOptions.
 */
function callsIn(source: ts.SourceFile, checker: ts.TypeChecker): IInitCall[] {
  const calls: IInitCall[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && callsInit(node, checker)) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      const location = `${relative(SRC, source.fileName)}:${String(line)}`;
      calls.push({ location, quiet: isQuiet(node.arguments[0], checker) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}

/**
 * Finds the init calls in src/. Each file is read alone: names resolve within
 * it, and imports stay unresolved.
 * @returns Each call's file and line, and whether its options come from quietInitOptions.
 */
function initCalls(): IInitCall[] {
  const program = ts.createProgram(sourceFiles(), { noLib: true, noResolve: true, types: [] });
  const checker = program.getTypeChecker();
  return program.getSourceFiles().flatMap((source) => callsIn(source, checker));
}

describe('Actual API connections', () => {
  it('builds the options of every init call with quietInitOptions', () => {
    const calls = initCalls();

    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((call) => !call.quiet).map((call) => call.location)).toEqual([]);
  });

  it('sets verbose to false even when the settings already carry true', () => {
    const local = { dataDir: '/data', verbose: true };
    const server = { ...local, serverURL: 'http://actual:5006', password: TEST_CREDENTIAL };

    expect(quietInitOptions(local)).toEqual({ dataDir: '/data', verbose: false });
    expect(quietInitOptions(server)).toEqual({ ...server, verbose: false });
  });
});
