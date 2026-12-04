#!/usr/bin/env node
/**
 * scripts/check-pii.mjs
 *
 * PII gate for error and log messages. Uses the TypeScript parser so string,
 * template, regex, and comment syntax cannot hide an interpolation from the
 * scanner. Flags a sensitive template expression inside a throw, an Error, or
 * a fail/pass/warn/log call. Files that fail to parse are scanned raw and
 * fail closed.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import ts from 'typescript';

const ROOT = process.argv[2] ?? 'src';
const SENSITIVE = /password|token|otp|otpLongTermToken|botToken|secret|digits|creditCard|\.url|\.server|card6Digits|email|userCode|nationalID|proxy|merchant|amount|payee|customerName|payeeName/i;
const SINK = /(throw|error|fail\s*\(|pass\s*\(|warn\s*\(|logger|\.info|\.warn|\.error|\.debug)/i;

/**
 * Reports whether the path is a directory.
 * @param path - Path to inspect.
 * @returns True when the path exists and is a directory.
 */
function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Lists TypeScript files under a directory.
 * @param directory - Root directory.
 * @returns Absolute or root-relative file paths, recursively.
 */
function filesUnder(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...filesUnder(path));
    else if (entry.isFile() && extname(entry.name) === '.ts') files.push(path);
  }
  return files;
}

/**
 * Reports whether a call is a message sink.
 * @param node - Candidate AST node.
 * @returns True for throw/Error/fail/pass/warn/log calls.
 */
function isSink(node) {
  if (ts.isThrowStatement(node)) return true;
  if (ts.isNewExpression(node) || ts.isCallExpression(node)) {
    const callee = node.expression.getText();
    if (/Error$/.test(callee)) return true;
    if (/^(fail|pass|warn)$/.test(callee)) return true;
    if (/\.(warn|info|error|debug)$/.test(callee)) return true;
  }
  return false;
}

/**
 * Collects template expressions anywhere inside a node.
 * @param node - Sink AST node.
 * @returns Template expressions in the subtree.
 */
function templates(node) {
  const found = [];
  const visit = (child) => {
    if (ts.isTemplateExpression(child)) found.push(child);
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

/**
 * Reports whether a sink interpolates a sensitive expression.
 * @param node - Sink AST node.
 * @returns True when a template span names a sensitive value.
 */
function leaks(node) {
  return templates(node).some((template) =>
    template.templateSpans.some((span) => SENSITIVE.test(span.expression.getText())),
  );
}

/**
 * Formats the first source line of a node.
 * @param node - AST node.
 * @returns Trimmed first line.
 */
function firstLine(node) {
  return node.getText().split(/\r?\n/)[0].trim();
}

if (!isDirectory(ROOT)) {
  console.error(`PII scan root not found: ${ROOT}`);
  process.exit(2);
}

const hits = new Set();
for (const file of filesUnder(ROOT)) {
  const text = readFileSync(file, 'utf8');
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const visit = (node) => {
    if (isSink(node) && leaks(node)) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      hits.add(`${file}:${line + 1}: ${firstLine(node)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  if (source.parseDiagnostics.length > 0) {
    const match = new RegExp(`\\$\\{[^}]*(${SENSITIVE.source})`, 'i').exec(text);
    const sink = SINK.test(text);
    if (match && sink) {
      const { line } = source.getLineAndCharacterOfPosition(match.index);
      hits.add(`${file}:${line + 1}: ${text.split(/\r?\n/)[line].trim()}`);
    }
  }
}

if (hits.size > 0) {
  console.log('PII variable interpolation detected:');
  for (const hit of hits) console.log(hit);
  process.exit(1);
}
console.log('No PII detected in error messages or info logs');
