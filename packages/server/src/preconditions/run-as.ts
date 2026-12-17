import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import { chownSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Environment variable naming the OS account preconditions run as. */
export const PRECONDITION_USER_VARIABLE = 'PROMPTSHEON_PRECONDITION_USER';

/** Prefix of the throwaway working directory each precondition (and the startup probe) runs in. */
export const PRECONDITION_WORK_DIRECTORY_PREFIX = 'promptsheon-precondition-';

/** The program that reads an account's ids, and that the startup probe runs as the account. */
const ID_PROGRAM = '/usr/bin/id';

/** Milliseconds a lookup or the startup probe may take before it counts as failed. */
const ACCOUNT_CHECK_TIMEOUT_MS = 5_000;

/** The program the startup probe starts as the account and kills, as a timed-out precondition is killed. */
const SLEEP_PROGRAM = '/bin/sleep';
/** Seconds the probe's sleeper would run if the server could not kill it; bounds how long a failed probe takes. */
const SLEEPER_SECONDS = '2';
/** Milliseconds after which the probe kills its sleeper. */
const SLEEPER_KILL_AFTER_MS = 100;

/** What the server needs to run preconditions as another account, named in every refusal of one it cannot use. */
const SWITCH_RIGHTS = 'the server needs root, or CAP_SETUID, CAP_SETGID, CAP_CHOWN and CAP_KILL, to run preconditions as another account';

/** An account name or numeric uid as `id` takes it; never an option, a path or whitespace. */
const ACCOUNT_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\$?$/;

/** The OS account a precondition's process runs as: its name, uid and primary gid. */
export interface ProcessIdentity {
  user: string;
  uid: number;
  gid: number;
}

/** What resolving a precondition user reads from the host; {@link systemAccountHost} on a real server. */
export interface AccountHost {
  platform: NodeJS.Platform;
  /** The server's own uid; undefined where there are none (Windows). */
  uid: number | undefined;
  /** The uid and primary gid of `account`, or null when there is no such account. */
  lookup(account: string): { uid: number; gid: number } | null;
  /**
   * Does what running a precondition as `identity` needs: hands it a
   * working directory, starts a process as it there, and kills one that
   * overruns. Null when all of it worked, else why it did not.
   */
  probe(identity: ProcessIdentity): string | null;
}

/**
 * The account preconditions run as, from {@link PRECONDITION_USER_VARIABLE},
 * or null when it is unset and they run as the server's user. Fails closed:
 * an account that is set but cannot be used stops the server from starting,
 * rather than letting preconditions run with the server's own rights.
 *
 * @throws Error naming the variable when the platform has no uids, the
 *   account does not exist, is root or the server's own user, or no process
 *   could be started as it (the server needs root, or CAP_SETUID and
 *   CAP_SETGID, to switch users)
 */
export function resolvePreconditionUser(account: string | undefined, host: AccountHost = systemAccountHost): ProcessIdentity | null {
  if (account === undefined || account === '') return null;
  // Typed so that a call narrows like a throw.
  const refuse: (why: string) => never = (why) => {
    throw new Error(`${PRECONDITION_USER_VARIABLE}=${JSON.stringify(account)} cannot be used: ${why}; fix or unset it`);
  };
  if (host.platform === 'win32' || host.uid === undefined) refuse('this platform cannot start a process as another user');
  if (!ACCOUNT_PATTERN.test(account)) refuse('it must be an account name or a numeric uid');
  const ids = host.lookup(account);
  if (ids === null) refuse('there is no such account on this host');
  const identity: ProcessIdentity = { user: account, uid: ids.uid, gid: ids.gid };
  if (identity.uid === 0) refuse('it is root, which would give preconditions more rights than the server, not fewer');
  if (identity.uid === host.uid) refuse('it is the server\'s own user, which isolates nothing; name a dedicated account');
  const failure = host.probe(identity);
  if (failure !== null) refuse(`preconditions could not be run as uid ${identity.uid} (${failure}); ${SWITCH_RIGHTS}`);
  return identity;
}

/** Reads accounts with `/usr/bin/id` and probes them with real spawns; for the running server. */
export const systemAccountHost: AccountHost = {
  platform: process.platform,
  uid: process.getuid?.(),
  lookup(account) {
    const uid = idOf(['-u', account]);
    const gid = idOf(['-g', account]);
    return uid === null || gid === null ? null : { uid, gid };
  },
  probe(identity) {
    const workDirectory = mkdtempSync(join(tmpdir(), PRECONDITION_WORK_DIRECTORY_PREFIX));
    try {
      chownSync(workDirectory, identity.uid, identity.gid);
      const options: SpawnSyncOptionsWithStringEncoding = {
        cwd: workDirectory, env: {}, uid: identity.uid, gid: identity.gid, shell: false, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
      };
      const ran = spawnSync(ID_PROGRAM, ['-u'], { ...options, timeout: ACCOUNT_CHECK_TIMEOUT_MS });
      if (ran.error) return ran.error.message;
      if (ran.status !== 0) return `${ID_PROGRAM} exited with ${ran.status ?? ran.signal}: ${ran.stderr.trim()}`;
      const reported = ran.stdout.trim();
      if (reported !== String(identity.uid)) return `the process ran as uid ${reported}`;
      // A precondition that overruns its timeout is killed; a server that may not signal the account's processes could not stop it.
      const sleeper = spawnSync(SLEEP_PROGRAM, [SLEEPER_SECONDS], { ...options, timeout: SLEEPER_KILL_AFTER_MS, killSignal: 'SIGKILL' });
      return sleeper.signal === 'SIGKILL' ? null : 'a process running as it could not be killed';
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    } finally {
      rmSync(workDirectory, { recursive: true, force: true });
    }
  },
};

/** The number `id` prints for `args`, or null when it fails. */
function idOf(args: readonly string[]): number | null {
  const ran = spawnSync(ID_PROGRAM, args, { env: {}, shell: false, stdio: ['ignore', 'pipe', 'ignore'], timeout: ACCOUNT_CHECK_TIMEOUT_MS, encoding: 'utf8' });
  if (ran.error || ran.status !== 0) return null;
  const value = ran.stdout.trim();
  return /^\d+$/.test(value) ? Number(value) : null;
}
