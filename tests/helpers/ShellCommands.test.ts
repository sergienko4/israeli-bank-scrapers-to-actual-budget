import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { LEADING_RESERVED_WORDS, readShell } from './ShellCommands.js';
import { NO_NPM, RUNS_NPM } from './ShellSamples.js';

/** The reader follows the runner's bash 5; macOS's bash 3.2 reads some of the samples differently. */
const BASH_MAJOR = Number(spawnSync('bash', ['-c', 'echo "${BASH_VERSINFO[0]}"'], { encoding: 'utf8' }).stdout);
const RUNS_RUNNER_BASH = BASH_MAJOR >= 5 || process.env.CI === 'true';

/** A leading `NAME=value` or `NAME[key]=value` word, which bash reads as an assignment rather than a command name. */
const ASSIGNMENT = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/;

/** The error for a substitution that closes with a here-document unread, which bash reads at whatever newline comes next. */
const UNREAD = 'a substitution that closes before its here-document';

/**
 * Lists the command names a script runs, as reading it can tell.
 * @param run - The script.
 * @returns The first word of each command that is neither a leading reserved word nor an assignment.
 */
function commandNames(run: string): (string | undefined)[] {
  return readShell(run).commands.map((words) => words.find((word) => !LEADING_RESERVED_WORDS.has(word.text) && !ASSIGNMENT.test(word.text))?.text);
}

describe('readShell', () => {
  it.each(RUNS_NPM)('reads npm as a command of %j', (run) => {
    expect(readShell(run).errors).toEqual([]);
    expect(commandNames(run)).toContain('npm');
  });

  it.each(NO_NPM)('reads no npm command in %j', (run) => {
    expect(readShell(run).errors).toEqual([]);
    expect(commandNames(run)).not.toContain('npm');
  });

  it.each([
    ['a single quote', "echo 'never closed", 'a single quote that never closes'],
    ['a double quote', 'echo "never closed', 'a double quote that never closes'],
    ['an ANSI-C quote', "echo $'never closed", 'an ANSI-C quote that never closes'],
    ['a backtick', 'echo `never closed', 'a backtick that never closes'],
    ['a command substitution', 'echo $(echo never closed', 'a $( that never closes'],
    ['a process substitution', 'cat <(echo never closed', 'a <( that never closes'],
    ['a parameter expansion', 'echo ${x', 'a ${ that never closes'],
    ['a quote in a ${ } offset', "echo ${x:'abc}", 'a single quote that never closes'],
    ['a subshell', '(echo never closed', 'a ( that never closes'],
    ['a stray )', 'echo done )', 'a ) with no ( to close'],
    ['a here-document', 'cat <<EOF\nno delimiter follows', 'a here-document that never reaches EOF'],
    ['a here-document whose last line continues', 'cat <<EOF\nEOF\\', 'a here-document that never reaches EOF'],
    ['a here-document a $( ) leaves to a single quote', "echo $(cat <<'true') '\ntrue\n'\nnpm ci\ntrue", UNREAD],
    ['a here-document a $( ) leaves to a double quote', "echo $(cat <<'true') \"\ntrue\n\"\nnpm ci\ntrue", UNREAD],
    ['a here-document a $( ) leaves to an ANSI-C quote', "echo $(cat <<'true') $'\ntrue\n'\nnpm ci\ntrue", UNREAD],
    ['a here-document a $( ) leaves to an array', "a=($(cat <<'true')\ntrue\n)\nnpm ci\ntrue", UNREAD],
    ['a here-document a $( ) leaves to arithmetic', "echo $(cat <<'true') $((\ntrue\n1 ))\nnpm ci\ntrue", UNREAD],
    ['a here-document a $( ) leaves to a ${ }', "echo $(cat <<'true') ${x:-\ntrue\n}\nnpm ci\ntrue", UNREAD],
    ['a here-document a $( ) leaves to a regular expression', "echo $(cat <<'true') && [[ x =~ (\ntrue\n) ]]\nnpm ci\ntrue", UNREAD],
    ['a here-document a $( ) leaves to a later one', "echo $(cat <<A) $(cat <<'B'\n$(npm ci)\nA\nB\n)\nA", UNREAD],
    ['here-documents two $( ) leave to the line', "echo $(cat <<true) $(cat <<'C')\n$(npm ci)\ntrue\nC\ntrue", UNREAD],
    ['here-documents two <( ) leave to the line', "cat <(cat <<true) <(cat <<'C')\n$(npm ci)\ntrue\nC\ntrue", UNREAD],
    ['a here-document a nested $( ) leaves', "echo $(cat <<A) $(echo $(cat <<'B'\n$(npm ci)\nA\nB\n))\nA", UNREAD],
    ['a here-document a $( ) in a subshell leaves', "cat <<'OUT'; (cat <<'A'; echo $(cat <<B))\n$(npm ci)\nB\nOUT\nA", UNREAD],
    ['a here-document a $( ) in double quotes leaves', "cat <<OUT; echo \"A=[$(cat <<'A')]\"\n$(npm ci)\nA\nOUT", UNREAD],
    ['a here-document a $( ) in a ${ } leaves', "echo ${x:-$(cat <<'true')}\n$(npm ci)\ntrue", UNREAD],
    ['a here-document a $( ) in reread arithmetic leaves', 'echo $(( $(cat <<A) ) )\n$(npm ci)\nA', UNREAD],
    ['a here-document a $( ) leaves before a failed arithmetic', 'echo $(( $(cat <<A)\nA\n$(( 1 << "2" + 0$(echo\n) ))\n$(npm ci)\n2\nA\n) ) x', UNREAD],
    ['an array', 'a=(never closed', 'an array that never closes'],
    ['a ; in an array', 'a=(x; y)', 'a ; inside an array'],
    ['an array across a waiting here-document', "cat <<'EOF'; a=(\nEOF\n)\n\nnpm ci; exit 0\nEOF", 'an array that spans a pending here-document'],
    ['an appended array across a waiting here-document', "cat <<EOF; a+=(\nEOF\n)\n\nnpm ci; exit 0\nEOF", 'an array that spans a pending here-document'],
    ['a declared array across a waiting here-document', "cat <<'EOF' && declare -a a=(\nEOF\n)\n\nnpm ci; exit 0\nEOF", 'an array that spans a pending here-document'],
    ['an array comment before a waiting here-document', "cat <<'EOF'; a=( # c\nEOF\n)\n\nnpm ci; exit 0\nEOF", 'an array that spans a pending here-document'],
    ['a condition', '[[ -n x && true', 'a [[ that never closes'],
    ['a ; in a condition', '[[ -n x; ]]', 'a [[ that never closes'],
    ['a case', 'case x in x) true', 'a case that never closes'],
    ['a case without in', 'case x foo) true ;; esac', 'a case with no in'],
    ['a ; in a case pattern', 'case x in a;b) echo ;; esac', 'a ; inside a case pattern'],
    ['a < in a case pattern', 'case x in a<b) echo ;; esac', 'a < inside a case pattern'],
    ['a regular expression group', '[[ x =~ (a ]] && npm ci', 'a regular expression ( that never closes'],
    ['a $ before a line continuation', 'echo "$\\\n(true)"', 'a line continuation after $'],
    ['a continuation that joins <<-', 'cat <<\\\n-EOF\n\tEOF\n-EOF', 'a line continuation inside an operator'],
    ['a continuation that joins ((', '(\\\n( 1 ))', 'a line continuation inside an operator'],
    ['a continuation that joins &>', 'true &\\\n> /dev/null npm ci', 'a line continuation inside an operator'],
    ['a continuation that joins <( in a condition', '[[ -e <\\\n(npm ci) ]]', 'a line continuation inside an operator'],
    ['a continuation that joins <( in a regular expression', '[[ x =~ (<\\\n(npm ci)) ]] || true', 'a line continuation inside an operator'],
    ['a continuation that joins >( in a ${ }', 'echo ${x:->\\\n\\\n(npm ci)}', 'a line continuation inside an operator'],
    ['a continuation that joins <<', 'cat <\\\n<EOF\nEOF', 'a line continuation inside an operator'],
    ['a ${ command; } substitution', 'echo ${ npm ci; }', 'a ${ command; } substitution'],
    ['a ${|command; } substitution', 'echo ${|npm ci; }', 'a ${ command; } substitution'],
    ['a ${ command; } substitution after a tab', 'echo ${\tnpm ci; }', 'a ${ command; } substitution'],
    ['a ${ command; } substitution after a newline', 'echo ${\nnpm ci\n}', 'a ${ command; } substitution'],
    ['a ${ command; } substitution after a continuation', 'echo ${\\\n npm ci; }', 'a ${ command; } substitution'],
    ['a ${ command; } substitution in double quotes', 'echo "${ npm ci; }"', 'a ${ command; } substitution'],
    ['a ${ command; } substitution in a here-document', 'cat <<EOF\n${ npm ci; }\nEOF', 'a ${ command; } substitution'],
    ['a substitution in a here-document delimiter', 'cat <<$(true)\n$(true)', 'a here-document delimiter this scan cannot read'],
    ['an ANSI-C here-document delimiter', "cat <<$'\\x45OF'\nEOF\n\\x45OF", 'a here-document delimiter this scan cannot read'],
    ['a $[ ] arithmetic expansion', 'echo $[1 + 1]', 'a $[ ] arithmetic expansion'],
    ['a redirection with no target', 'echo hi >', 'a > with nothing to redirect'],
  ])('reports %s it cannot read', (_label, run, error) => {
    expect(readShell(run).errors).toContain(error);
  });

  it('removes quotes and escapes from words and marks the ones that expand', () => {
    const run = 'MSG="a b" n"p"m $\'c\\x69\' "$X" ${Y}z `true` # done';

    expect(readShell(run).commands).toEqual([
      [{ text: 'true', expands: false }],
      [
        { text: 'MSG=a b', expands: false },
        { text: 'npm', expands: false },
        { text: 'ci', expands: false },
        { text: '$X', expands: true },
        { text: '${Y}z', expands: true },
        { text: '`…`', expands: true },
      ],
    ]);
  });

  it('drops comments from the code and keeps a # that is quoted or inside a word', () => {
    expect(readShell('echo hi # comment\necho "# kept" \'#\' a#b').code).toBe('echo hi \necho "# kept" \'#\' a#b');
  });

  it('keeps the reserved words before a command name in its words', () => {
    const run = 'if ! npm ci; then :; fi';

    expect(readShell(run).commands.map((words) => words.map((word) => word.text))).toEqual([['if', '!', 'npm', 'ci'], ['then', ':'], ['fi']]);
  });

  it('keeps the script text whole when it rereads (( )) as subshells', () => {
    const run = '((echo $(echo # a comment\n) ) )\nNODE_OPTIONS=--version node scripts/local.mjs';

    expect(readShell(run).code).toBe('((echo $(echo \n) ) )\nNODE_OPTIONS=--version node scripts/local.mjs');
  });

  it('reads a here-document queued outside a substitution only after the substitution closes', () => {
    const script = readShell('cat <<EOF; echo $(( $(true\nbody\nEOF\n) x ) y )\necho ok');

    expect(script.commands.map((words) => words.map((word) => word.text).join(' '))).toEqual(['cat', 'true', 'body', 'EOF', '$(…) x', 'y', 'echo $(…)']);
    expect(script.errors).toEqual(['a here-document that never reaches EOF']);
  });

  it.each(['$(( ', '"$(( '])('reads %j nested two dozen deep in well under a second', (opener) => {
    const started = performance.now();
    const script = readShell(opener.repeat(24));

    expect(performance.now() - started).toBeLessThan(1000);
    expect(script.errors).toContain('a $( that never closes');
  });
});

describe.skipIf(!RUNS_RUNNER_BASH)('the samples agree with bash', () => {
  let work = '';
  let log = '';

  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), 'shell-samples-'));
    log = join(work, 'npm-calls.log');
    mkdirSync(join(work, 'bin'));
    writeFileSync(join(work, 'bin', 'npm'), '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "${FAKE_DIR}/npm-calls.log"\n');
    chmodSync(join(work, 'bin', 'npm'), 0o755);
  });

  afterAll(() => {
    rmSync(work, { recursive: true, force: true });
  });

  /**
   * Runs a script as Actions runs a `shell: bash` step, with npm faked.
   * @param run - The script.
   * @returns Whether bash ran npm, and the script's exit status.
   */
  function bashRun(run: string): { ranNpm: boolean; status: number | null } {
    rmSync(log, { force: true });
    writeFileSync(join(work, 'step.sh'), run);
    const { status } = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', 'step.sh'], {
      cwd: work,
      env: { PATH: `${join(work, 'bin')}:${process.env.PATH ?? ''}`, FAKE_DIR: work },
      timeout: 20_000,
    });
    return { ranNpm: existsSync(log), status };
  }

  it.each(RUNS_NPM)('bash runs npm from %j', (run) => {
    expect(bashRun(run).ranNpm).toBe(true);
  });

  it.each(NO_NPM)('bash runs %j cleanly without npm', (run) => {
    expect(bashRun(run)).toEqual({ ranNpm: false, status: 0 });
  });
});
