/**
 * The argument vector of a precondition: the program to run and its
 * arguments, handed to the operating system as they are, with no shell in
 * between. A command line typed as one string is split into an argv here,
 * once, when it is written; nothing is ever re-parsed or expanded when the
 * precondition runs.
 */

/** Most arguments an argv may hold, the program included. */
export const MAX_ARGV_LENGTH = 64;

/** Most characters one argument may hold. */
export const MAX_ARGUMENT_LENGTH = 4096;

/** Why a command line could not become an argv, or an argv is malformed. */
export type ArgvParse = { ok: true; argv: string[] } | { ok: false; reason: string };

/**
 * Characters a POSIX shell would treat as syntax (pipes, lists, redirection,
 * substitution, globbing, grouping, comments, home expansion). Outside quotes
 * the tokenizer refuses them instead of passing them on, so a line that looks
 * like shell never silently means something else: quote them to mean the
 * character itself.
 */
const SHELL_SYNTAX = new Set(['|', '&', ';', '<', '>', '(', ')', '$', '`', '*', '?', '[', ']', '{', '}', '~', '#', '!']);

/** Inside double quotes a shell still substitutes these, so they must be escaped there. */
const DOUBLE_QUOTED_SYNTAX = new Set(['$', '`']);

/** Characters a backslash escapes inside double quotes, as in a POSIX shell. */
const DOUBLE_QUOTED_ESCAPABLE = new Set(['"', '\\', '$', '`']);

/** C0 control characters and DEL: a newline is a command separator, a NUL ends a C string. */
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

const WHITESPACE = new Set([' ', '\t']);

/**
 * Splits a command line into an argv the way a POSIX shell splits words,
 * without expanding anything: whitespace separates arguments, single quotes
 * keep everything literally, double quotes keep everything but `\"`, `\\`,
 * `` \` `` and `\$`, and a backslash outside quotes escapes the next
 * character. Unquoted shell syntax, unescaped `$` or backquote inside double
 * quotes, control characters and unterminated quotes are refused, so every
 * line accepted here means the same argv to a shell.
 */
export function parseCommandLine(line: string): ArgvParse {
  if (CONTROL_CHARACTER.test(line.replace(/\t/g, ' '))) return { ok: false, reason: 'the command contains a control character such as a newline' };
  const argv: string[] = [];
  let current = '';
  let inWord = false;
  let index = 0;
  while (index < line.length) {
    const char = line.charAt(index);
    if (WHITESPACE.has(char)) {
      if (inWord) argv.push(current);
      current = '';
      inWord = false;
      index += 1;
      continue;
    }
    inWord = true;
    if (char === "'") {
      const end = line.indexOf("'", index + 1);
      if (end === -1) return { ok: false, reason: 'the command has an unterminated single quote' };
      current += line.slice(index + 1, end);
      index = end + 1;
      continue;
    }
    if (char === '"') {
      const quoted = readDoubleQuoted(line, index + 1);
      if (!quoted.ok) return quoted;
      current += quoted.text;
      index = quoted.next;
      continue;
    }
    if (char === '\\') {
      if (index + 1 >= line.length) return { ok: false, reason: 'the command ends with a lone backslash' };
      current += line.charAt(index + 1);
      index += 2;
      continue;
    }
    if (SHELL_SYNTAX.has(char)) {
      return { ok: false, reason: `the command uses shell syntax "${char}" outside quotes; preconditions run without a shell, so quote it to mean the character itself` };
    }
    current += char;
    index += 1;
  }
  if (inWord) argv.push(current);
  return validateArgv(argv);
}

/** The text of a double-quoted span starting after its opening quote, and where scanning resumes. */
function readDoubleQuoted(line: string, start: number): { ok: true; text: string; next: number } | { ok: false; reason: string } {
  let text = '';
  let index = start;
  while (index < line.length) {
    const char = line.charAt(index);
    if (char === '"') return { ok: true, text, next: index + 1 };
    if (char === '\\' && index + 1 < line.length && DOUBLE_QUOTED_ESCAPABLE.has(line.charAt(index + 1))) {
      text += line.charAt(index + 1);
      index += 2;
      continue;
    }
    if (DOUBLE_QUOTED_SYNTAX.has(char)) {
      return { ok: false, reason: `the command uses "${char}" inside double quotes, which a shell would substitute; use single quotes to mean the character itself` };
    }
    text += char;
    index += 1;
  }
  return { ok: false, reason: 'the command has an unterminated double quote' };
}

/**
 * Checks an argv given directly: one to {@link MAX_ARGV_LENGTH} arguments, a
 * non-empty program, each argument at most {@link MAX_ARGUMENT_LENGTH}
 * characters and free of control characters.
 */
export function validateArgv(argv: readonly string[]): ArgvParse {
  if (argv.length === 0) return { ok: false, reason: 'the command names no program' };
  if (argv.length > MAX_ARGV_LENGTH) return { ok: false, reason: `the command has more than ${MAX_ARGV_LENGTH} arguments` };
  if (argv[0] === '') return { ok: false, reason: 'the program name is empty' };
  for (const argument of argv) {
    if (argument.length > MAX_ARGUMENT_LENGTH) return { ok: false, reason: `an argument is longer than ${MAX_ARGUMENT_LENGTH} characters` };
    if (CONTROL_CHARACTER.test(argument)) return { ok: false, reason: 'an argument contains a control character such as a newline' };
  }
  return { ok: true, argv: [...argv] };
}

/** Arguments a shell reads back unchanged without quotes. */
const PLAIN_ARGUMENT = /^[A-Za-z0-9_\/.,:=+@%^-]+$/;

/**
 * Renders an argv as one command line for display: plain arguments as they
 * are, every other one single-quoted. {@link parseCommandLine} reads the line
 * back to the same argv.
 */
export function formatArgv(argv: readonly string[]): string {
  return argv.map((argument) => (PLAIN_ARGUMENT.test(argument) ? argument : `'${argument.replace(/'/g, `'\\''`)}'`)).join(' ');
}
