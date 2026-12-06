/**
 * Reads a bash script into the simple commands it runs.
 *
 * It follows bash's own quoting, so a scan of its commands sees what bash
 * would run: single, double and ANSI-C quotes (decoded as bash decodes them),
 * backslash escapes and line continuations, comments, command and process
 * substitutions (`$( )`, backticks, `<( )`), parameter expansions that hold
 * either, arithmetic, `case` statements (whose patterns are not commands),
 * array assignments, `[[ ]]` conditions and the regular expression after
 * their `=~`, and here-documents, whose body bash expands unless the
 * delimiter is quoted. As in bash, a command or process substitution keeps
 * its own queue of here-documents, read at its own newlines.
 *
 * Where bash keeps quotes as text and then expands what they hold — inside
 * arithmetic, in a `${x:offset:length}`, and in the `-`, `=` or `+` word of a
 * `${ }` inside double quotes or a here-document body — a `'…'` or `$'…'` span
 * protects what bash's parser skips over, but the substitutions in it are read
 * as commands, because bash runs them.
 *
 * It reads; it does not interpret. It expands no variable, follows no control
 * flow, parses no compound command beyond what reading needs, and runs
 * nothing. A construct it cannot close — a quote, substitution,
 * here-document, array, condition, regular expression group or `case` that
 * never ends, or an unbalanced parenthesis — an operator bash refuses inside
 * an array, condition or `case` pattern, and a construct this reader does not
 * follow — a `$` before a line continuation, a line continuation between two
 * characters it would join into one operator, an expansion in a
 * here-document delimiter, a substitution that closes before its
 * here-document (bash reads it at whatever newline comes next, even one
 * inside a quote), an array that spans a line while a here-document waits
 * (bash reads it there), a `$[ ]` arithmetic expansion, the `${ command; }`
 * and `${|command; }` substitutions of bash 5.3 — are reported, so a
 * caller can refuse the script rather than guess at it.
 */

/** One word of a simple command. */
export interface IShellWord {
  /** The word with its quotes and escapes removed; expansions are kept as written. */
  readonly text: string;
  /** Whether part of the word is an expansion or substitution, whose value reading cannot know. */
  readonly expands: boolean;
}

/** What a script runs, as far as reading it can tell. */
export interface IShellScript {
  /**
   * Every simple command, including those inside substitutions and
   * here-document bodies, with its words as read. Reserved words stay in
   * them: a command may start with any of `LEADING_RESERVED_WORDS` before its
   * name, be a `[[ ]]` condition, the head of a `case`, `for` or `select`, or
   * a closing word such as `fi`. A caller finds the name past them.
   */
  readonly commands: readonly (readonly IShellWord[])[];
  /** Each construct the reader could not close. */
  readonly errors: readonly string[];
  /** The script with its comments removed. */
  readonly code: string;
}

/** A here-document whose body starts after the current line. */
interface IHeredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
  /** A quoted delimiter makes the body plain text; otherwise bash expands it. */
  readonly literal: boolean;
}

/**
 * Where a `case` statement is: before its subject, before `in`, before a
 * pattern, inside one after `(` or `|`, or in the commands of an arm.
 */
type CaseMode = 'subject' | 'in' | 'pattern' | 'patternWord' | 'body';

/** The command being read in one command list, with the subshells and `case` statements open in it. */
interface IListState {
  words: IShellWord[];
  depth: number;
  /** The open `case` statements, innermost last. */
  cases: CaseMode[];
  /** Whether every word so far is an unquoted reserved word, so the next may be one too. */
  leading: boolean;
  /** Inside `[[ ]]`, where `&&`, `||`, parentheses, `<` and `>` are part of the condition. */
  condition: boolean;
  /** Right after an unquoted `=~` in a condition, where the next word is a regular expression. */
  regex: boolean;
}

/** How a word is read: as in a command, where `NAME=(` opens an array; in a condition, where it does not; or as a regular expression. */
type WordMode = 'command' | 'condition' | 'regex';

/** Characters that end an unquoted word. `<` and `>` do too, unless they open a process substitution. */
const WORD_END = new Set([' ', '\t', '\n', ';', '&', '|', '(', ')', '<', '>']);

/** A word that opens an array assignment when `(` follows it. */
const ARRAY_NAME = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=$/;

/** Operators that are words of a `[[ ]]` condition, longest first; `<(` and `>(` still substitute a process. */
const CONDITION_OPERATOR = /^(?:&&|\|\||[()!|]|[<>](?!\())/;

/** Reserved words that may stand before a command name. A command's words keep them, so a caller finds its name past them. */
export const LEADING_RESERVED_WORDS: ReadonlySet<string> = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', '{']);

/** Reserved words that close a compound command, after which another closing reserved word may follow. */
const CLOSING = new Set(['}', 'fi', 'done', 'esac']);

/** The operators a line continuation between their two characters would join, as `<\⏎<` makes `<<`. */
const JOINED_OPERATORS = new Set(['&&', '||', ';;', ';&', '|&', '&>', '<<', '<>', '<&', '>>', '>|', '>&', '((', '))', '<(', '>(']);

/** The error for a line continuation that joins two operator characters. */
const CONTINUED_OPERATOR = 'a line continuation inside an operator';

/** A here-document line that an odd number of backslashes continues onto the next. */
const CONTINUED_LINE = /(?:^|[^\\])(?:\\\\)*\\$/;

/** Every redirection operator, longest first. */
const REDIRECTION = /^(?:<<<|<<-|<<|<>|<&|<|>>|>\||>&|>|&>>|&>)/;

/** Characters a backslash escapes inside double quotes. */
const DOUBLE_ESCAPES = '$`"\\';

/** A `${ }` read up to an offset or length, which bash expands as arithmetic: `${x:1}`, `${x: -1}`, `${a[@]:0:2}`. */
const PARAMETER_OFFSET = /^[#!]?(?:[A-Za-z_]\w*|\d+|[@*#?$!-])(?:\[[^\]]*\])?:(?![-=?+])/;

/** A `${ }` read up to a `-`, `=` or `+` word, whose quotes are text when the `${ }` is inside double quotes. */
const PARAMETER_WORD = /^[#!]?(?:[A-Za-z_]\w*|\d+|[@*#?$!-])(?:\[[^\]]*\])?:?[-=+]/;

/** What ends the commands of a `case` arm, longest first. */
const CASE_END = /^(?:;;&|;;|;&)/;

/** A word bash reads as the descriptor of a redirection when `<` or `>` follows it. */
const DESCRIPTOR = /^(?:\d+|\{[A-Za-z_]\w*\})$/;

/** An ANSI-C escape bash decodes: named, octal, hex, Unicode or control. */
const ANSI_C_ESCAPE = /\\(?:[abeEfnrtv\\'"?]|[0-7]{1,3}|x[\dA-Fa-f]{1,2}|u[\dA-Fa-f]{1,4}|U[\dA-Fa-f]{1,8}|c(?:\\\\|[\s\S]))/g;

/** The characters named ANSI-C escapes stand for. */
const ANSI_C_NAMED: Readonly<Record<string, string>> = {
  a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?',
};

/**
 * Decodes one ANSI-C escape as bash does: an octal value keeps its low byte, `\c?` is DEL.
 * @param escape - The escape, backslash included.
 * @returns The character it stands for, or the escape as written when bash keeps it.
 */
function ansiCChar(escape: string): string {
  const kind = escape[1];
  const named = ANSI_C_NAMED[kind];
  if (named !== undefined) return named;
  if (kind === 'c') return escape[2] === '?' ? '\x7f' : String.fromCharCode(escape.toUpperCase().charCodeAt(2) & 0x1f);
  const code = /\d/.test(kind) ? Number.parseInt(escape.slice(1), 8) & 0xff : Number.parseInt(escape.slice(2), 16);
  return code > 0x10ffff ? escape : String.fromCodePoint(code);
}

/**
 * Decodes the contents of an ANSI-C string `$'…'` as bash does; a NUL ends it.
 * @param text - The contents, escapes as written.
 * @returns The string bash makes of them.
 */
function decodeAnsiC(text: string): string {
  return text.replace(ANSI_C_ESCAPE, ansiCChar).split('\0')[0];
}

/**
 * Removes the line continuations from text as written, as bash does before it reads a token.
 * @param text - Source text; an escaped backslash continues nothing.
 * @returns The text with each unescaped backslash-newline removed.
 */
function joinLines(text: string): string {
  return text.replace(/\\([\s\S])/g, (pair, c: string) => (c === '\n' ? '' : pair));
}

/** Where a reader was before an arithmetic expression it may have to reread as commands. */
interface IMark {
  readonly pos: number;
  readonly commands: number;
  readonly errors: number;
  readonly pending: readonly IHeredoc[];
  readonly comments: number;
}

/** Reads one script, or one substitution or here-document body inside it. */
class Reader {
  private pos = 0;
  private expanded = false;
  /** The source of the last word read, to tell a reserved word from a quoted or escaped one. */
  private raw = '';
  /** The here-documents queued on the current line, read at its end. */
  private readonly pending: IHeredoc[] = [];
  private readonly commands: IShellWord[][] = [];
  private readonly errors: string[] = [];
  private readonly comments: [number, number][] = [];
  /**
   * Where an arithmetic expression already failed to close, so it is not
   * read again. Nothing read before it changes how it reads: a newline in it
   * reads no here-document, and a substitution in it starts its own queue.
   */
  private readonly failedArithmetic = new Set<number>();

  /**
   * Creates a reader.
   * @param src - The text to read.
   */
  constructor(private readonly src: string) {}

  /**
   * Reads the text as a script.
   * @returns What it runs.
   */
  script(): IShellScript {
    this.list(false);
    this.heredocs();
    return this.result();
  }

  /**
   * Reads the text as an unquoted here-document body, where only expansions are code.
   * @returns What the body runs.
   */
  body(): IShellScript {
    while (this.pos < this.src.length) {
      const c = this.src[this.pos];
      if (c === '\\') this.pos += 2;
      else if (c === '$') this.dollar(true);
      else if (c === '`') this.backtick(false);
      else this.pos++;
    }
    return this.result();
  }

  /**
   * Collects what has been read.
   * @returns The commands, errors and comment-free text.
   */
  private result(): IShellScript {
    const code = this.comments.reduceRight((text, [start, end]) => text.slice(0, start) + text.slice(end), this.src);
    return { commands: this.commands, errors: this.errors, code };
  }

  /**
   * Reads commands up to the end of the text or, when nested, the `)` that closes a substitution.
   * @param nested - Whether an unmatched `)` closes the list.
   * @returns Whether a closing `)` was found.
   */
  private list(nested: boolean): boolean {
    const state: IListState = { words: [], depth: 0, cases: [], leading: true, condition: false, regex: false };
    let closed = false;
    while (this.pos < this.src.length && !closed) closed = this.listToken(state, nested);
    this.endCommand(state);
    if (state.depth > 0) this.errors.push('a ( that never closes');
    if (state.cases.length > 0) this.errors.push('a case that never closes');
    return closed;
  }

  /**
   * Reads one token as a command, a `[[ ]]` condition or a `case` pattern needs.
   * @param state - The list being read.
   * @param nested - Whether an unmatched `)` closes the list.
   * @returns True when the token closed the list.
   */
  private listToken(state: IListState, nested: boolean): boolean {
    const mode = state.cases.at(-1);
    if (state.condition) this.conditionToken(state);
    else if (mode === 'pattern' || mode === 'patternWord') this.patternToken(state);
    else return this.token(state, nested);
    return false;
  }

  /**
   * Reads one token: a blank, comment, operator, parenthesis or word.
   * @param state - The list being read.
   * @param nested - Whether an unmatched `)` closes the list.
   * @returns True when the token closed the list.
   */
  private token(state: IListState, nested: boolean): boolean {
    const c = this.src[this.pos];
    const next = this.src[this.pos + 1];
    if (c === ' ' || c === '\t') this.pos++;
    else if (c === '\\' && next === '\n') this.continuation();
    else if (c === '#') this.comment();
    else if (c === '\n') this.newline(state);
    else if (((c === '<' || c === '>') && next !== '(') || (c === '&' && next === '>')) this.redirection();
    else if (c === ';' || c === '&' || c === '|') this.separator(state);
    else if (c === '(') this.open(state);
    else if (c === ')') return this.close(state, nested);
    else this.addWord(state, this.word());
    return false;
  }

  /**
   * Reads one token inside `[[ ]]`, where newlines, `&&`, `||`, parentheses, `<` and `>` are part of the condition.
   * @param state - The list being read.
   */
  private conditionToken(state: IListState): void {
    const c = this.src[this.pos];
    if (c === ' ' || c === '\t') this.pos++;
    else if (c === '\n') this.lineEnd();
    else if (c === '\\' && this.src[this.pos + 1] === '\n') this.continuation();
    else if (c === '#') this.comment();
    else if (state.regex && !this.wordEnds('regex')) this.conditionWord(state, 'regex');
    else this.conditionPart(state);
  }

  /**
   * Reads an operator, separator or word of a `[[ ]]` condition.
   * @param state - The list being read.
   */
  private conditionPart(state: IListState): void {
    const c = this.src[this.pos];
    const op = CONDITION_OPERATOR.exec(this.src.slice(this.pos))?.[0];
    if (op !== undefined) {
      this.pos += op.length;
      state.words.push({ text: op, expands: false });
      state.regex = false;
    } else if (c === ';' || c === '&') this.separator(state);
    else this.conditionWord(state, 'condition');
  }

  /**
   * Reads one word of a `[[ ]]` condition. After an unquoted `=~` the next
   * word is a regular expression, and `]]` ends the condition.
   * @param state - The list being read.
   * @param mode - How to read the word.
   */
  private conditionWord(state: IListState, mode: WordMode): void {
    this.addWord(state, this.word(mode));
    state.regex = mode === 'condition' && this.raw === '=~';
    if (this.raw === ']]') this.endCondition(state);
  }

  /**
   * Ends a `[[ ]]` condition at its `]]`, after which a closing reserved word may follow.
   * @param state - The list being read.
   */
  private endCondition(state: IListState): void {
    state.condition = false;
    state.leading = true;
  }

  /**
   * Steps past a line continuation, refusing one between two characters it would join into one operator.
   */
  private continuation(): void {
    const before = this.src[this.pos - 1] ?? '';
    this.pos += 2;
    if (JOINED_OPERATORS.has(before + this.afterContinuations())) this.errors.push(CONTINUED_OPERATOR);
  }

  /**
   * Finds the character after any line continuations at the current position.
   * @returns It, or the empty string at the end of the text.
   */
  private afterContinuations(): string {
    let at = this.pos;
    while (this.src.startsWith('\\\n', at)) at += 2;
    return this.src[at] ?? '';
  }

  /**
   * Reads one token of a `case` pattern list. Its words are patterns, not
   * commands, but substitutions in them still run, a process substitution
   * included; `esac` where a pattern would start closes the statement.
   * @param state - The list being read.
   */
  private patternToken(state: IListState): void {
    const c = this.src[this.pos];
    if (c === ' ' || c === '\t') this.pos++;
    else if (c === '\n') this.lineEnd();
    else if (c === '\\' && this.src[this.pos + 1] === '\n') this.continuation();
    else if (c === '#') this.comment();
    else if (c === ')') this.patternEnd(state);
    else if (c === '|' || c === '(') this.setCase(state, 'patternWord', 1);
    else if (';&<>'.includes(c) && this.wordEnds('command')) this.refuse(`a ${c} inside a case pattern`);
    else this.patternWord(state, this.word());
  }

  /**
   * Handles one word of a `case` pattern list: `esac` closes the statement, any other word is a pattern.
   * @param state - The list being read.
   * @param word - The word, or undefined when there was none.
   */
  private patternWord(state: IListState, word: IShellWord | undefined): void {
    if (word === undefined) return;
    if (state.cases.at(-1) === 'patternWord' || this.raw !== 'esac') {
      this.setCase(state, 'patternWord', 0);
      return;
    }
    state.cases.pop();
    state.words.push(word);
    state.leading = true;
  }

  /**
   * Ends a `case` pattern at its `)`: the commands of the arm follow.
   * @param state - The list being read.
   */
  private patternEnd(state: IListState): void {
    this.setCase(state, 'body', 1);
    state.leading = true;
  }

  /**
   * Moves the innermost `case` statement on.
   * @param state - The list being read.
   * @param mode - Where it now is.
   * @param width - How many characters the move consumes.
   */
  private setCase(state: IListState, mode: CaseMode, width: number): void {
    this.pos += width;
    state.cases[state.cases.length - 1] = mode;
  }

  /**
   * Records an operator bash refuses here, and skips it.
   * @param what - What was found, for the message.
   */
  private refuse(what: string): void {
    this.errors.push(what);
    this.pos++;
  }

  /**
   * Ends the current command at an unquoted newline and reads any here-document bodies that follow it.
   * @param state - The list being read.
   */
  private newline(state: IListState): void {
    this.endCommand(state);
    this.lineEnd();
  }

  /**
   * Steps past an unquoted newline and reads any here-document bodies that follow it.
   */
  private lineEnd(): void {
    this.pos++;
    this.heredocs();
  }

  /**
   * Ends the current command at `;`, `&` or `|`; `;;`, `;&` and `;;&` also end a `case` arm.
   * @param state - The list being read.
   */
  private separator(state: IListState): void {
    const armEnd = state.cases.at(-1) === 'body' ? CASE_END.exec(this.src.slice(this.pos))?.[0] : undefined;
    this.pos += armEnd?.length ?? 1;
    this.endCommand(state);
    if (armEnd !== undefined) state.cases[state.cases.length - 1] = 'pattern';
  }

  /**
   * Opens a subshell, or reads an arithmetic command `(( ))`.
   * @param state - The list being read.
   */
  private open(state: IListState): void {
    this.endCommand(state);
    if (this.src[this.pos + 1] === '(') {
      this.pos += 2;
      if (this.arithmetic()) return;
      this.pos -= 2;
    }
    this.pos++;
    state.depth++;
  }

  /**
   * Handles `)`: it closes a subshell, or the list.
   * @param state - The list being read.
   * @param nested - Whether an unmatched `)` closes the list.
   * @returns True when it closed the list.
   */
  private close(state: IListState, nested: boolean): boolean {
    this.pos++;
    this.endCommand(state);
    if (state.depth > 0) state.depth--;
    else if (nested) return true;
    else this.errors.push('a ) with no ( to close');
    return false;
  }

  /**
   * Skips a comment to the end of its line; a backslash in it continues nothing.
   */
  private comment(): void {
    const start = this.pos;
    const end = this.src.indexOf('\n', start);
    this.pos = end === -1 ? this.src.length : end;
    this.comments.push([start, this.pos]);
  }

  /**
   * Reads a redirection and its target; `<<` and `<<-` queue a here-document.
   */
  private redirection(): void {
    const op = REDIRECTION.exec(this.src.slice(this.pos))?.[0] ?? this.src[this.pos];
    this.pos += op.length;
    this.continuedRedirection(op);
    for (let width = this.blankWidth(); width > 0; width = this.blankWidth()) this.pos += width;
    const start = this.pos;
    const target = this.word();
    if (target === undefined) this.errors.push(`a ${op} with nothing to redirect`);
    else if (op === '<<' || op === '<<-') this.queueHeredoc(target.text, op === '<<-', start);
  }

  /**
   * Refuses a line continuation right after a redirection operator that joins it into a longer one, as `<<\⏎-` makes `<<-`.
   * @param op - The operator just read.
   */
  private continuedRedirection(op: string): void {
    if (!this.src.startsWith('\\\n', this.pos)) return;
    const after = this.afterContinuations();
    if (JOINED_OPERATORS.has(op.slice(-1) + after) || (op === '<<' && after === '-')) this.errors.push(CONTINUED_OPERATOR);
  }

  /**
   * Measures the blank at the current position: a space, a tab or a line continuation.
   * @returns Its width, or 0 when there is none.
   */
  private blankWidth(): number {
    const c = this.src[this.pos];
    if (c === ' ' || c === '\t') return 1;
    return this.src.startsWith('\\\n', this.pos) ? 2 : 0;
  }

  /**
   * Queues a here-document. A line continuation in its delimiter quotes
   * nothing; a `$` or backtick in it is refused, as bash neither expands it
   * nor reads it the way a word is read.
   * @param delimiter - The delimiter, unquoted.
   * @param stripTabs - Whether the operator was `<<-`.
   * @param start - Where the delimiter starts in the text.
   */
  private queueHeredoc(delimiter: string, stripTabs: boolean, start: number): void {
    const raw = joinLines(this.src.slice(start, this.pos));
    if (/[$`]/.test(raw)) this.errors.push('a here-document delimiter this scan cannot read');
    this.pending.push({ delimiter, stripTabs, literal: /['"\\]/.test(raw) });
  }

  /**
   * Adds a word to the current command, tracking `case` and `[[` by their unquoted reserved words.
   * @param state - The list being read.
   * @param word - The word, or undefined when there was none.
   */
  private addWord(state: IListState, word: IShellWord | undefined): void {
    if (word === undefined) return;
    const reserved = state.leading && this.raw === word.text;
    const mode = state.cases.at(-1);
    state.words.push(word);
    state.leading = reserved && (LEADING_RESERVED_WORDS.has(word.text) || CLOSING.has(word.text));
    if (mode === 'subject') state.cases[state.cases.length - 1] = 'in';
    else if (mode === 'in') this.caseIn(state);
    else if (reserved) this.reservedWord(state, word.text);
  }

  /**
   * Reads the `in` of a `case` statement, after which its patterns start.
   * @param state - The list being read.
   */
  private caseIn(state: IListState): void {
    if (this.raw !== 'in') this.errors.push('a case with no in');
    this.endCommand(state);
    state.cases[state.cases.length - 1] = 'pattern';
  }

  /**
   * Tracks the reserved words that open or close a `case` statement or a `[[ ]]` condition.
   * @param state - The list being read.
   * @param text - The reserved word.
   */
  private reservedWord(state: IListState, text: string): void {
    if (text === 'case') state.cases.push('subject');
    else if (text === 'esac') state.cases.pop();
    else if (text === '[[') state.condition = true;
  }

  /**
   * Records the current command, if it has any words, and starts the next.
   * @param state - The list being read.
   */
  private endCommand(state: IListState): void {
    if (state.condition) this.errors.push('a [[ that never closes');
    if (state.words.length > 0) this.commands.push(state.words);
    state.words = [];
    state.leading = true;
    state.condition = false;
    state.regex = false;
  }

  /**
   * Reads one word, joining its quoted and unquoted parts.
   * @param mode - How to read it; only in a command does `NAME=(` open an array.
   * @returns The word, or undefined when there is none here or it is the descriptor number of a redirection.
   */
  private word(mode: WordMode = 'command'): IShellWord | undefined {
    const start = this.pos;
    this.expanded = false;
    let text = '';
    while (this.pos < this.src.length && !this.wordEnds(mode)) {
      text += mode === 'regex' && this.src[this.pos] === '(' ? this.regexGroup() : this.wordPart();
      if (mode === 'command' && this.src[this.pos] === '(' && ARRAY_NAME.test(text)) text += this.array();
    }
    const c = this.src[this.pos];
    this.raw = joinLines(this.src.slice(start, this.pos));
    if (this.pos === start || (DESCRIPTOR.test(this.raw) && (c === '<' || c === '>'))) return undefined;
    return { text, expands: this.expanded };
  }

  /**
   * Reads the elements of an array assignment: words, blanks, newlines and comments up to `)`.
   * @returns The elements as written, in parentheses.
   */
  private array(): string {
    const expanded = this.expanded;
    const items: string[] = [];
    let anyExpands = expanded;
    this.pos++;
    while (this.pos < this.src.length && this.src[this.pos] !== ')') {
      const c = this.src[this.pos];
      if (c === ' ' || c === '\t' || c === '\n') this.arrayBlank(c === '\n');
      else if (c === '\\' && this.src[this.pos + 1] === '\n') this.pos += 2;
      else if (c === '#') this.comment();
      else {
        const item = this.word();
        if (item === undefined) break;
        items.push(item.text);
        anyExpands ||= item.expands;
      }
    }
    this.expanded = anyExpands;
    if (this.src[this.pos] !== ')') {
      this.errors.push(this.pos < this.src.length ? `a ${this.src[this.pos]} inside an array` : 'an array that never closes');
      return `(${items.join(' ')}`;
    }
    this.pos++;
    return `(${items.join(' ')})`;
  }

  /**
   * Steps past a blank between array elements. Bash reads the here-documents
   * queued on the line at a newline here, which this reader does not follow,
   * so it reports one that comes while any is queued.
   * @param newline - Whether the blank is a newline.
   */
  private arrayBlank(newline: boolean): void {
    if (newline && this.pending.length > 0) this.errors.push('an array that spans a pending here-document');
    this.pos++;
  }

  /**
   * Tells whether the next character ends an unquoted word.
   * @param mode - How the word is read; in a regular expression, `(` and `|` are part of it.
   * @returns True at a blank, newline or operator.
   */
  private wordEnds(mode: WordMode): boolean {
    const c = this.src[this.pos];
    if ((c === '<' || c === '>') && this.src[this.pos + 1] === '(') return false;
    if (mode === 'regex' && (c === '(' || c === '|')) return false;
    return WORD_END.has(c);
  }

  /**
   * Reads a parenthesized group of a `=~` regular expression as bash does,
   * through its matching `)`: blanks, newlines, operators and `#` in it are
   * text, while quotes, escapes and substitutions are read as in a word.
   * @returns Its text.
   */
  private regexGroup(): string {
    let depth = 0;
    let text = '';
    do {
      const c = this.src[this.pos];
      depth += c === '(' ? 1 : c === ')' ? -1 : 0;
      text += this.groupPart(c);
    } while (depth > 0 && this.pos < this.src.length);
    if (depth > 0) this.errors.push('a regular expression ( that never closes');
    return text;
  }

  /**
   * Reads one part of a regular expression group.
   * @param c - The character at the current position.
   * @returns Its text.
   */
  private groupPart(c: string): string {
    if (c === '\\' && this.src[this.pos + 1] === '\n') return this.textContinuation();
    if ('\\\'"$`'.includes(c) || ((c === '<' || c === '>') && this.src[this.pos + 1] === '(')) return this.wordPart();
    this.pos++;
    return c;
  }

  /**
   * Steps past a line continuation in text where operators are only text,
   * refusing one between `<` or `>` and a `(`, which bash joins into a
   * process substitution.
   * @returns The nothing it stands for.
   */
  private textContinuation(): string {
    const before = this.src[this.pos - 1];
    this.pos += 2;
    if ((before === '<' || before === '>') && this.afterContinuations() === '(') this.errors.push(CONTINUED_OPERATOR);
    return '';
  }

  /**
   * Reads one part of an unquoted word.
   * @returns Its text.
   */
  private wordPart(): string {
    const c = this.src[this.pos];
    const next = this.src[this.pos + 1];
    if (c === '\\') return this.escape(next);
    if (c === "'") return this.single();
    if (c === '"') return this.double();
    if (c === '$') return this.dollar(false);
    if (c === '`') return this.backtick(false);
    if (c === '<' || c === '>') return this.substitution(`${c}(`, 2);
    this.pos++;
    return c;
  }

  /**
   * Reads a backslash outside quotes: a line continuation, or an escaped character.
   * @param next - The character after it.
   * @returns The character it stands for.
   */
  private escape(next: string | undefined): string {
    if (next === undefined) {
      this.pos++;
      return '\\';
    }
    this.pos += 2;
    return next === '\n' ? '' : next;
  }

  /**
   * Reads a single-quoted string, where nothing is special.
   * @returns Its contents.
   */
  private single(): string {
    const end = this.src.indexOf("'", this.pos + 1);
    if (end === -1) return this.unterminated('a single quote');
    const text = this.src.slice(this.pos + 1, end);
    this.pos = end + 1;
    return text;
  }

  /**
   * Reads an ANSI-C string `$'…'`, where a backslash escapes any character, a quote included.
   * @returns Its contents, decoded as bash decodes them.
   */
  private ansiC(): string {
    const at = this.quoteEnd(true);
    if (at >= this.src.length) return this.unterminated('an ANSI-C quote');
    const text = this.src.slice(this.pos + 1, at);
    this.pos = at + 1;
    return decodeAnsiC(text);
  }

  /**
   * Finds the `'` that closes the quote opening at the current position.
   * @param escapes - Whether a backslash escapes the next character, as in `$'…'`.
   * @returns Its index, or the length of the text when none closes it.
   */
  private quoteEnd(escapes: boolean): number {
    let at = this.pos + 1;
    while (at < this.src.length && this.src[at] !== "'") at += escapes && this.src[at] === '\\' ? 2 : 1;
    return at;
  }

  /**
   * Reads a `'…'` or `$'…'` span whose quotes bash keeps as text before it
   * expands what they hold, so the substitutions in it run.
   * @param escapes - Whether a backslash escapes the next character, as in `$'…'`.
   * @returns Its contents.
   */
  private expandedQuote(escapes: boolean): string {
    const at = this.quoteEnd(escapes);
    if (at >= this.src.length) return this.unterminated('a single quote');
    const text = this.src.slice(this.pos + 1, at);
    this.pos = at + 1;
    this.absorb(new Reader(text).body());
    return text;
  }

  /**
   * Reads a double-quoted string, where expansions and substitutions still run.
   * @returns Its contents.
   */
  private double(): string {
    this.pos++;
    let text = '';
    while (this.pos < this.src.length) {
      if (this.src[this.pos] === '"') {
        this.pos++;
        return text;
      }
      text += this.doublePart();
    }
    return text + this.unterminated('a double quote');
  }

  /**
   * Reads one part of a double-quoted string.
   * @returns Its text.
   */
  private doublePart(): string {
    const c = this.src[this.pos];
    const next = this.src[this.pos + 1];
    if (c === '$') return this.dollar(true);
    if (c === '`') return this.backtick(true);
    if (c === '\\' && next === '\n') {
      this.pos += 2;
      return '';
    }
    if (c === '\\' && next !== undefined && DOUBLE_ESCAPES.includes(next)) {
      this.pos += 2;
      return next;
    }
    this.pos++;
    return c;
  }

  /**
   * Reads what a `$` starts: a substitution, arithmetic, a parameter, or a quote.
   * @param quoted - Whether the `$` is inside double quotes or a here-document body.
   * @returns Its text.
   */
  private dollar(quoted: boolean): string {
    const next = this.src[this.pos + 1];
    if (this.src.startsWith('\\\n', this.pos + 1)) return this.continuedDollar();
    if (next === '(' && this.src[this.pos + 2] === '(') return this.dollarArithmetic();
    if (next === '(') return this.substitution('$(', 2);
    if (next === '{') return this.parameter(quoted);
    if (next === '[') this.errors.push('a $[ ] arithmetic expansion');
    if (next === "'" && !quoted) {
      this.pos++;
      return this.ansiC();
    }
    if (next === '"' && !quoted) {
      this.pos++;
      return this.double();
    }
    this.pos++;
    if (next !== undefined && /[\w@*#?$!-]/.test(next)) this.expanded = true;
    return '$';
  }

  /**
   * Refuses a `$` followed by a line continuation, which bash joins to what follows it, a substitution included.
   * @returns The `$`.
   */
  private continuedDollar(): string {
    this.errors.push('a line continuation after $');
    this.pos++;
    return '$';
  }

  /**
   * Reads `$(( ))`, or `$(` followed by a subshell when what follows is not arithmetic.
   * @returns Its text.
   */
  private dollarArithmetic(): string {
    this.pos += 3;
    if (this.arithmetic()) {
      this.expanded = true;
      return '$((…))';
    }
    this.pos -= 3;
    return this.substitution('$(', 2);
  }

  /**
   * Reads an arithmetic expression through its closing `))`; substitutions in it still run.
   * A start that failed once fails again without being reread, so nested
   * openers cost polynomial time, not exponential.
   * @returns Whether it closed as arithmetic. If not, nothing read is kept and the position is unchanged.
   */
  private arithmetic(): boolean {
    const start = this.pos;
    if (this.failedArithmetic.has(start)) return false;
    const mark: IMark = { pos: start, commands: this.commands.length, errors: this.errors.length, pending: [...this.pending], comments: this.comments.length };
    if (this.arithmeticBody()) return true;
    this.restore(mark);
    this.failedArithmetic.add(start);
    return false;
  }

  /**
   * Reads the body of an arithmetic expression up to a `)` at its own depth.
   * @returns True when that `)` is the first of `))`, which it steps past.
   */
  private arithmeticBody(): boolean {
    let depth = 0;
    while (this.pos < this.src.length) {
      const c = this.src[this.pos];
      if (c === ')' && depth === 0) {
        if (this.src[this.pos + 1] !== ')') return false;
        this.pos += 2;
        return true;
      }
      depth += c === '(' ? 1 : c === ')' ? -1 : 0;
      this.arithmeticPart();
    }
    return false;
  }

  /**
   * Forgets what was read since a mark, the here-documents queued then included.
   * @param mark - Where the reader was.
   */
  private restore(mark: IMark): void {
    this.pos = mark.pos;
    this.commands.length = mark.commands;
    this.errors.length = mark.errors;
    this.pending.splice(0, this.pending.length, ...mark.pending);
    this.comments.length = mark.comments;
  }

  /**
   * Reads one part of an arithmetic expression as bash does: a backslash
   * escapes any character, a quoted or escaped parenthesis counts for nothing,
   * and bash expands the whole expression as if double-quoted, so a `'…'` or
   * `$'…'` span is text whose substitutions still run.
   */
  private arithmeticPart(): void {
    const c = this.src[this.pos];
    const next = this.src[this.pos + 1];
    if (c === '\\') this.pos += 2;
    else if (c === '"') this.double();
    else if (c === "'") this.expandedQuote(false);
    else if (c === '$' && next === "'") {
      this.pos++;
      this.expandedQuote(true);
    } else if (c === '`') this.backtick(false);
    else if (c === '$') this.dollar(true);
    else this.pos++;
  }

  /**
   * Reads a command or process substitution as a nested command list.
   * @param opener - How it opens, for the error message.
   * @param width - The length of the opener.
   * @returns Its text, which reading cannot know.
   */
  private substitution(opener: string, width: number): string {
    this.pos += width;
    if (!this.nestedList()) this.errors.push(`a ${opener} that never closes`);
    this.expanded = true;
    return `${opener}…)`;
  }

  /**
   * Reads the commands of a substitution as bash does: it keeps its own
   * queue of here-documents, so a newline in it reads only the documents
   * queued in it. It reports one it closes with unread, which bash reads at
   * whatever newline comes next, even one inside a quote.
   * @returns Whether it closed.
   */
  private nestedList(): boolean {
    const outer = this.pending.splice(0);
    const closed = this.list(true);
    if (this.pending.splice(0).length > 0) this.errors.push('a substitution that closes before its here-document');
    this.pending.push(...outer);
    return closed;
  }

  /**
   * Reads a parameter expansion `${…}`; quotes and substitutions inside it are
   * read as bash reads them. It refuses the `${ command; }` and `${|command; }`
   * forms, which bash 5.3 runs as commands.
   * @param quoted - Whether the `${` is inside double quotes, arithmetic or a here-document body.
   * @returns Its text.
   */
  private parameter(quoted: boolean): string {
    this.pos += 2;
    const first = this.afterContinuations();
    if (first !== '' && ' \t\n|'.includes(first)) this.errors.push('a ${ command; } substitution');
    let text = '';
    while (this.pos < this.src.length && this.src[this.pos] !== '}') {
      const expands = PARAMETER_OFFSET.test(text) || (quoted && PARAMETER_WORD.test(text));
      text += this.parameterPart(expands, quoted || expands);
    }
    this.expanded = true;
    if (this.pos >= this.src.length) return `\${${text}${this.unterminated('a ${')}`;
    this.pos++;
    return `\${${text}}`;
  }

  /**
   * Reads one part of a parameter expansion. A quote in it protects a `}`,
   * even inside double quotes; unquoted, a process substitution in it runs.
   * @param expands - Whether bash keeps its quotes as text and expands what they hold.
   * @param quoted - Whether it is read as inside double quotes, where neither a process substitution nor a line continuation is code.
   * @returns Its text.
   */
  private parameterPart(expands: boolean, quoted: boolean): string {
    const c = this.src[this.pos];
    const next = this.src[this.pos + 1];
    if (c === '\\' && next === '\n' && !quoted) return this.textContinuation();
    if (c === '\\') return this.escape(next);
    if (c === "'") return expands ? this.expandedQuote(false) : this.single();
    if (c === '"') return this.double();
    if (c === '$' && next === "'") {
      this.pos++;
      return expands ? this.expandedQuote(true) : this.ansiC();
    }
    if (c === '$') return this.dollar(quoted);
    if (c === '`') return this.backtick(false);
    if ((c === '<' || c === '>') && next === '(' && !quoted) return this.substitution(`${c}(`, 2);
    this.pos++;
    return c;
  }

  /**
   * Reads a backtick substitution and the commands in it.
   * @param quoted - Whether it is directly inside double quotes, where `\"` is also unescaped; not in `${ }` or a here-document body.
   * @returns Its text, which reading cannot know.
   */
  private backtick(quoted: boolean): string {
    let at = this.pos + 1;
    let inner = '';
    while (at < this.src.length && this.src[at] !== '`') {
      const next = this.src[at + 1];
      const escaped = this.src[at] === '\\' && next !== undefined && ('$`\\'.includes(next) || (quoted && next === '"'));
      inner += escaped ? next : this.src[at];
      at += escaped ? 2 : 1;
    }
    if (at >= this.src.length) return this.unterminated('a backtick');
    this.pos = at + 1;
    this.absorb(new Reader(inner).script());
    this.expanded = true;
    return '`…`';
  }

  /** Reads the bodies of the here-documents queued on the line just ended. */
  private heredocs(): void {
    for (const doc of this.pending.splice(0)) {
      const body = this.heredocBody(doc);
      if (!doc.literal) this.absorb(new Reader(body).body());
    }
  }

  /**
   * Reads one here-document body, up to the line that is its delimiter.
   * @param doc - The here-document.
   * @returns The body.
   */
  private heredocBody(doc: IHeredoc): string {
    const lines: string[] = [];
    while (this.pos < this.src.length) {
      const line = this.heredocLine(doc.literal);
      if ((doc.stripTabs ? line.replace(/^\t+/, '') : line) === doc.delimiter) return lines.join('\n');
      lines.push(line);
    }
    this.errors.push(`a here-document that never reaches ${doc.delimiter}`);
    return lines.join('\n');
  }

  /**
   * Reads one line of a here-document body. In an unquoted body, a line
   * ending in an odd number of backslashes continues onto the next, and the
   * joined line is what bash compares with the delimiter.
   * @param literal - Whether the delimiter was quoted, so nothing continues.
   * @returns The line, continuations joined.
   */
  private heredocLine(literal: boolean): string {
    let line = '';
    let continued = true;
    while (continued && this.pos < this.src.length) {
      const end = this.src.indexOf('\n', this.pos);
      const stop = end === -1 ? this.src.length : end;
      const part = this.src.slice(this.pos, stop);
      this.pos = Math.min(stop + 1, this.src.length);
      continued = !literal && end !== -1 && CONTINUED_LINE.test(part);
      line += continued ? part.slice(0, -1) : part;
    }
    return line;
  }

  /**
   * Keeps the commands and errors of a nested reader.
   * @param nested - What the nested reader found.
   */
  private absorb(nested: IShellScript): void {
    this.commands.push(...nested.commands.map((words) => [...words]));
    this.errors.push(...nested.errors);
  }

  /**
   * Records a construct that runs to the end of the text.
   * @param what - What never closed.
   * @returns The empty string, as the construct has no more text.
   */
  private unterminated(what: string): string {
    this.errors.push(`${what} that never closes`);
    this.pos = this.src.length;
    return '';
  }
}

/**
 * Reads a bash script into the simple commands it runs.
 * @param script - The script, as bash would receive it.
 * @returns Its commands, the constructs it could not close, and its text without comments.
 */
export function readShell(script: string): IShellScript {
  return new Reader(script).script();
}
