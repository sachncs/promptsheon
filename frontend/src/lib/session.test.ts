// Proves the session-identity subscription that clears cached query data on sign-out and identity change.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { clearSession, onSessionIdentityChange, setSession, type Session } from './session.ts';

const KEY = 'promptsheon:session:v1';

/** A minimal browser window: localStorage plus the event target methods session.ts uses. */
class FakeWindow extends EventTarget {
  readonly store = new Map<string, string>();
  readonly localStorage = {
    getItem: (key: string): string | null => this.store.get(key) ?? null,
    setItem: (key: string, value: string): void => { this.store.set(key, value); },
    removeItem: (key: string): void => { this.store.delete(key); },
  };
}

function session(orgId: string, userId: string, provider: string | null = null): Session {
  return { userId, userName: 'Ada', userEmail: 'ada@example.com', orgId, orgName: `Org ${orgId}`, provider };
}

let fakeWindow: FakeWindow;

beforeEach(() => {
  fakeWindow = new FakeWindow();
  (globalThis as { window?: unknown }).window = fakeWindow;
});

function countChanges(): { count: () => number; stop: () => void } {
  let calls = 0;
  const stop = onSessionIdentityChange(() => { calls += 1; });
  return { count: () => calls, stop };
}

describe('onSessionIdentityChange', () => {
  it('fires on sign-out', () => {
    setSession(session('org-a', 'user-a'));
    const changes = countChanges();
    clearSession();
    assert.equal(changes.count(), 1);
    changes.stop();
  });

  it('fires on sign-in and when a restore stores another user or organization', () => {
    const changes = countChanges();
    setSession(session('org-a', 'user-a'));
    setSession(session('org-b', 'user-a'));
    setSession(session('org-b', 'user-b'));
    assert.equal(changes.count(), 3);
    changes.stop();
  });

  it('does not fire when the same identity is rewritten or the change event is re-dispatched', () => {
    setSession(session('org-a', 'user-a'));
    const changes = countChanges();
    setSession(session('org-a', 'user-a', 'anthropic'));
    fakeWindow.dispatchEvent(new Event('promptsheon:session-changed'));
    assert.equal(changes.count(), 0);
    changes.stop();
  });

  it('does not fire when clearing an already empty session', () => {
    const changes = countChanges();
    clearSession();
    assert.equal(changes.count(), 0);
    changes.stop();
  });

  it('fires when another tab signs out', () => {
    setSession(session('org-a', 'user-a'));
    const changes = countChanges();
    fakeWindow.store.delete(KEY);
    fakeWindow.dispatchEvent(new Event('storage'));
    assert.equal(changes.count(), 1);
    changes.stop();
  });

  it('stops firing once unsubscribed', () => {
    const changes = countChanges();
    changes.stop();
    setSession(session('org-a', 'user-a'));
    assert.equal(changes.count(), 0);
  });
});
