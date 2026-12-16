import { describe, expect, it } from 'vitest';
import { formatArgv, MAX_ARGUMENT_LENGTH, MAX_ARGV_LENGTH, parseCommandLine, validateArgv } from '../../src/preconditions/argv.js';

const argvOf = (line: string): string[] => {
  const parsed = parseCommandLine(line);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.argv;
};

const refusalOf = (line: string): string => {
  const parsed = parseCommandLine(line);
  if (parsed.ok) throw new Error(`accepted ${JSON.stringify(parsed.argv)}`);
  return parsed.reason;
};

/** The strict tokenizer that turns a typed command line into the argv a precondition runs. */
describe('parseCommandLine', () => {
  it('splits on spaces and tabs, ignoring runs of them', () => {
    expect(argvOf('  /usr/bin/pg_isready  -h\tdb.internal -p 5432 ')).toEqual(['/usr/bin/pg_isready', '-h', 'db.internal', '-p', '5432']);
  });

  it('keeps everything inside single quotes literally, shell syntax included', () => {
    expect(argvOf(`/bin/echo '; rm -rf /' '$(id)' '\`id\`' 'a "b"' ''`)).toEqual(['/bin/echo', '; rm -rf /', '$(id)', '`id`', 'a "b"', '']);
  });

  it('reads double quotes and backslashes as a POSIX shell does', () => {
    expect(argvOf(`/bin/echo "it's" "say \\"hi\\"" "back\\\\slash" "\\$HOME" "keep\\n" a\\ b \\;`)).toEqual([
      '/bin/echo', "it's", 'say "hi"', 'back\\slash', '$HOME', 'keep\\n', 'a b', ';',
    ]);
  });

  it('joins adjacent quoted and unquoted parts into one argument', () => {
    expect(argvOf(`/bin/echo pre'fix'"suffix"`)).toEqual(['/bin/echo', 'prefixsuffix']);
  });

  it('refuses unquoted shell syntax rather than passing it on', () => {
    for (const line of ['/bin/true; rm -rf /', '/bin/true && x', '/bin/true | cat', '/bin/true > out', '/bin/echo $HOME', '/bin/echo $(id)', '/bin/echo `id`', '/bin/ls *', '/bin/ls ~', '/bin/true # note', '(x)', '/bin/echo {a,b}']) {
      expect(refusalOf(line), line).toMatch(/shell syntax/);
    }
  });

  it('refuses substitution inside double quotes, which a shell would expand', () => {
    expect(refusalOf('/bin/echo "$(id)"')).toMatch(/inside double quotes/);
    expect(refusalOf('/bin/echo "`id`"')).toMatch(/inside double quotes/);
  });

  it('refuses control characters, unterminated quotes, a trailing backslash and an empty line', () => {
    expect(refusalOf('/bin/true\n/bin/false')).toMatch(/control character/);
    expect(refusalOf('/bin/echo \u0000')).toMatch(/control character/);
    expect(refusalOf(`/bin/echo 'open`)).toMatch(/single quote/);
    expect(refusalOf('/bin/echo "open')).toMatch(/double quote/);
    expect(refusalOf('/bin/echo \\')).toMatch(/backslash/);
    expect(refusalOf('   ')).toMatch(/no program/);
    expect(refusalOf(`'' arg`)).toMatch(/program name is empty/);
  });
});

describe('validateArgv', () => {
  it('accepts an argv as given, empty arguments after the program included', () => {
    expect(validateArgv(['/bin/echo', '', '; rm -rf /'])).toEqual({ ok: true, argv: ['/bin/echo', '', '; rm -rf /'] });
  });

  it('refuses an empty argv, an empty program, control characters and oversized input', () => {
    expect(validateArgv([]).ok).toBe(false);
    expect(validateArgv(['']).ok).toBe(false);
    expect(validateArgv(['/bin/echo', 'a\nb']).ok).toBe(false);
    expect(validateArgv(['/bin/echo', 'x'.repeat(MAX_ARGUMENT_LENGTH + 1)]).ok).toBe(false);
    expect(validateArgv(Array.from({ length: MAX_ARGV_LENGTH + 1 }, () => 'x')).ok).toBe(false);
  });
});

describe('formatArgv', () => {
  it('quotes only what a shell would read differently, and reads back to the same argv', () => {
    const samples = [
      ['/usr/bin/pg_isready', '-h', 'db', '--port=5432'],
      ['/bin/echo', '; rm -rf /', '$(id)', "it's", '', 'a b', '"q"', '\\', '*', '~user'],
    ];
    expect(formatArgv(samples[0]!)).toBe('/usr/bin/pg_isready -h db --port=5432');
    expect(formatArgv(['/bin/echo', "it's"])).toBe(`/bin/echo 'it'\\''s'`);
    for (const argv of samples) expect(argvOf(formatArgv(argv))).toEqual(argv);
  });
});
