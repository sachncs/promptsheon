import { spawn, type SpawnOptions } from 'node:child_process';
import { chown, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PRECONDITION_WORK_DIRECTORY_PREFIX, type ProcessIdentity } from './run-as.js';

/** `PATH` of a precondition's process: the system directories only, never the server's own `PATH`. */
export const PRECONDITION_PATH = '/usr/bin:/bin';

/** Most bytes of output (stdout and stderr together) a precondition may write before it is killed. */
export const MAX_PRECONDITION_OUTPUT_BYTES = 64 * 1024;

/** Most characters of a precondition's output kept with its result, from the end. */
export const OUTPUT_EXCERPT_CHARS = 1024;

/** How one run of a command ended. */
export type CommandOutcome = 'passed' | 'failed' | 'timed_out' | 'output_exceeded' | 'error';

/** What one run of a command did. */
export interface CommandResult {
  outcome: CommandOutcome;
  /** The exit code, or null when the process was killed or never started. */
  exitCode: number | null;
  durationMs: number;
  /** Why the run did not pass, in words; empty when it passed. */
  detail: string;
  /** The end of what the command wrote, at most {@link OUTPUT_EXCERPT_CHARS} characters. */
  outputExcerpt: string;
}

/** Limits of one run. */
export interface CommandLimits {
  /** Milliseconds before the process and its children are killed. */
  timeoutMs: number;
  /** Bytes of output before the process and its children are killed; defaults to {@link MAX_PRECONDITION_OUTPUT_BYTES}. */
  maxOutputBytes?: number;
}

/** Runs an argv under {@link CommandLimits}; see {@link runCommand}. */
export type CommandRunner = (argv: readonly string[], limits: CommandLimits) => Promise<CommandResult>;

/**
 * The whole environment of a precondition's process, built from nothing:
 * none of the server's variables (API keys, the vault master key, the
 * database path, the JWT secret) is passed on. A check that needs a value
 * takes it as an argument.
 */
export function preconditionEnvironment(workDirectory: string): Record<string, string> {
  return { PATH: PRECONDITION_PATH, HOME: workDirectory, TMPDIR: workDirectory, LANG: 'C', LC_ALL: 'C' };
}

/**
 * How a precondition's process is spawned in `workDirectory`: no shell,
 * {@link preconditionEnvironment}, no stdin, its own process group where
 * there are groups, and, with `runAs`, the uid and gid of that account
 * instead of the server's (Node drops the supplementary groups too).
 */
export function preconditionSpawnOptions(workDirectory: string, runAs: ProcessIdentity | null, platform: NodeJS.Platform = process.platform): SpawnOptions {
  // A group of its own lets a kill reach the children it started too; Windows has no process groups.
  const ownGroup = platform !== 'win32';
  return {
    cwd: workDirectory,
    env: preconditionEnvironment(workDirectory),
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: ownGroup,
    windowsHide: true,
    ...(runAs ? { uid: runAs.uid, gid: runAs.gid } : {}),
  };
}

/** How {@link createCommandRunner} runs commands. */
export interface CommandRunnerOptions {
  /** The account each command runs as (`PROMPTSHEON_PRECONDITION_USER`); the server's own user when null or absent. */
  runAs?: ProcessIdentity | null;
}

/**
 * A runner that runs `argv[0]` with the rest of `argv` as its arguments,
 * with no shell: nothing in an argument is expanded, split or interpreted.
 * The process gets {@link preconditionSpawnOptions}: a fresh empty working
 * directory removed afterwards (owned by `runAs` when given, so the process
 * can use it), and its own process group, so a timeout or too much output
 * kills it and every child it started. Passes when it exits 0.
 */
export function createCommandRunner(options: CommandRunnerOptions = {}): CommandRunner {
  const runAs = options.runAs ?? null;
  return async (argv, limits) => {
    const [program, ...args] = argv;
    if (program === undefined) return { outcome: 'error', exitCode: null, durationMs: 0, detail: 'no program to run', outputExcerpt: '' };
    const workDirectory = await mkdtemp(join(tmpdir(), PRECONDITION_WORK_DIRECTORY_PREFIX));
    try {
      if (runAs) await chown(workDirectory, runAs.uid, runAs.gid);
      return await spawnAndWait(program, args, preconditionSpawnOptions(workDirectory, runAs), limits);
    } finally {
      await rm(workDirectory, { recursive: true, force: true });
    }
  };
}

/** Runs a command as the server's own user; see {@link createCommandRunner}. */
export const runCommand: CommandRunner = createCommandRunner();

function spawnAndWait(program: string, args: string[], spawnOptions: SpawnOptions, limits: CommandLimits): Promise<CommandResult> {
  const maxOutputBytes = limits.maxOutputBytes ?? MAX_PRECONDITION_OUTPUT_BYTES;
  const started = Date.now();
  const ownGroup = spawnOptions.detached === true;
  return new Promise((resolve) => {
    const child = spawn(program, args, spawnOptions);
    const chunks: Buffer[] = [];
    let outputBytes = 0;
    let stopped: { outcome: 'timed_out' | 'output_exceeded'; detail: string } | null = null;
    let spawnError: Error | null = null;

    const kill = (reason: NonNullable<typeof stopped>): void => {
      if (stopped) return;
      stopped = reason;
      killGroup(child.pid, ownGroup, () => child.kill('SIGKILL'));
      // A child that escaped the group may hold the pipes open; the result must not wait on it.
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const timer = setTimeout(() => kill({ outcome: 'timed_out', detail: `did not finish within ${limits.timeoutMs} ms and was killed` }), limits.timeoutMs);

    const collect = (chunk: Buffer): void => {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        kill({ outcome: 'output_exceeded', detail: `wrote more than ${maxOutputBytes} bytes of output and was killed` });
        return;
      }
      chunks.push(chunk);
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.on('error', (error) => {
      spawnError = error;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const durationMs = Date.now() - started;
      const outputExcerpt = Buffer.concat(chunks).toString('utf8').slice(-OUTPUT_EXCERPT_CHARS);
      if (spawnError) {
        resolve({ outcome: 'error', exitCode: null, durationMs, detail: `could not start: ${spawnError.message}`, outputExcerpt: '' });
      } else if (stopped) {
        resolve({ outcome: stopped.outcome, exitCode: null, durationMs, detail: stopped.detail, outputExcerpt });
      } else if (code === 0) {
        resolve({ outcome: 'passed', exitCode: 0, durationMs, detail: '', outputExcerpt });
      } else {
        resolve({ outcome: 'failed', exitCode: code, durationMs, detail: code === null ? 'was killed by a signal' : `exited with code ${code}`, outputExcerpt });
      }
    });
  });
}

/** Kills the process group led by `pid`, or the process alone where groups are unavailable. */
function killGroup(pid: number | undefined, ownGroup: boolean, killProcess: () => void): void {
  if (pid === undefined) return;
  if (ownGroup) {
    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      // The group is already gone; the process alone may still be ending.
    }
  }
  killProcess();
}
