import { userInfo } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { createCommandRunner, preconditionEnvironment, preconditionSpawnOptions } from '../../src/preconditions/command-runner.js';
import { PRECONDITION_USER_VARIABLE, resolvePreconditionUser, systemAccountHost, type AccountHost, type ProcessIdentity } from '../../src/preconditions/run-as.js';

const SERVER_UID = 501;
const CHECKER = { uid: 990, gid: 990 };

/** A Unix host where the server runs as {@link SERVER_UID} and `checker` exists; every probe succeeds unless told otherwise. */
function hostOf(overrides: Partial<AccountHost> = {}): AccountHost {
  return {
    platform: 'linux',
    uid: SERVER_UID,
    lookup: (account) => (account === 'checker' || account === '990' ? CHECKER : account === 'root' ? { uid: 0, gid: 0 } : account === 'self' ? { uid: SERVER_UID, gid: 20 } : null),
    probe: () => null,
    ...overrides,
  };
}

/** The identity this test process runs as, which it may always start processes as. */
function ownIdentity(): ProcessIdentity {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid === undefined || gid === undefined) throw new Error('this platform has no uids');
  return { user: userInfo().username, uid, gid };
}

const onUnix = process.platform === 'win32' ? it.skip : it;

/**
 * Preconditions run as a dedicated account when the operator names one: the
 * server resolves and proves it at startup, failing closed, and each
 * precondition's process gets that account's uid and gid and a working
 * directory it owns.
 */
describe('the precondition account', () => {
  it('is the server\'s own user when none is configured', () => {
    const host = hostOf({ probe: vi.fn(() => null) });
    expect(resolvePreconditionUser(undefined, host)).toBeNull();
    expect(resolvePreconditionUser('', host)).toBeNull();
    expect(host.probe).not.toHaveBeenCalled();
  });

  it('resolves a configured account by name or uid once a process has started as it', () => {
    const probe = vi.fn(() => null);
    expect(resolvePreconditionUser('checker', hostOf({ probe }))).toEqual({ user: 'checker', ...CHECKER });
    expect(resolvePreconditionUser('990', hostOf({ probe }))).toEqual({ user: '990', ...CHECKER });
    expect(probe).toHaveBeenCalledWith({ user: 'checker', ...CHECKER });
  });

  it.each([
    ['an account that does not exist', 'nobody-here', hostOf(), /there is no such account/],
    ['root', 'root', hostOf(), /it is root/],
    ['the server\'s own user', 'self', hostOf(), /server's own user/],
    ['something that is not an account name', '-u', hostOf(), /account name or a numeric uid/],
    ['a name with a path in it', '../etc', hostOf(), /account name or a numeric uid/],
    ['an account no process can start as', 'checker', hostOf({ probe: () => 'spawn EPERM' }), /preconditions could not be run as uid 990 \(spawn EPERM\); the server needs root, or CAP_SETUID, CAP_SETGID, CAP_CHOWN and CAP_KILL/],
    ['a platform without uids', 'checker', hostOf({ platform: 'win32', uid: undefined }), /cannot start a process as another user/],
  ])('fails closed, naming the variable, for %s', (_case, account, host, reason) => {
    expect(() => resolvePreconditionUser(account, host)).toThrow(new RegExp(`^${PRECONDITION_USER_VARIABLE}=`));
    expect(() => resolvePreconditionUser(account, host)).toThrow(reason);
  });

  it('spawns a precondition with the account\'s uid and gid, and nothing else changed', () => {
    const identity = { user: 'checker', ...CHECKER };
    const asServer = preconditionSpawnOptions('/tmp/work', null, 'linux');
    expect(asServer).toEqual({
      cwd: '/tmp/work', env: preconditionEnvironment('/tmp/work'), shell: false, stdio: ['ignore', 'pipe', 'pipe'], detached: true, windowsHide: true,
    });
    expect(asServer).not.toHaveProperty('uid');
    expect(preconditionSpawnOptions('/tmp/work', identity, 'linux')).toEqual({ ...asServer, uid: 990, gid: 990 });
    expect(preconditionSpawnOptions('/tmp/work', null, 'win32')).toMatchObject({ detached: false });
  });

  onUnix('runs a precondition as the account, in a working directory it owns', async () => {
    // A process may always be started as its own uid, so this exercises the real switch without root.
    const identity = ownIdentity();
    const run = createCommandRunner({ runAs: identity });
    expect(await run(['/usr/bin/id', '-u'], { timeoutMs: 5_000 })).toMatchObject({ outcome: 'passed', outputExcerpt: `${identity.uid}\n` });
    // `test -O .` passes only when the working directory belongs to the process's user.
    expect(await run(['/bin/test', '-O', '.'], { timeoutMs: 5_000 })).toMatchObject({ outcome: 'passed' });
  });

  onUnix('proves on the real host that a process starts as an account, and refuses the server\'s own', () => {
    const identity = ownIdentity();
    expect(systemAccountHost.lookup(identity.user)).toEqual({ uid: identity.uid, gid: expect.any(Number) });
    expect(systemAccountHost.lookup('promptsheon-no-such-account')).toBeNull();
    expect(systemAccountHost.probe(identity)).toBeNull();
    expect(() => resolvePreconditionUser(identity.user)).toThrow(/server's own user/);
  });
});
