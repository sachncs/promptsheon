// Proves how the console words a capability's repository binding on the capability, repository
// and merge request pages. Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  bindErrorMessage,
  bindFormSchema,
  bindingSummary,
  capabilityDrivenBy,
  drivesText,
  lastSyncText,
  syncPreviewLines,
} from './capability-binding.ts';

describe('bindingSummary and lastSyncText', () => {
  it('says where the capability is bound', () => {
    assert.equal(bindingSummary({ repositoryName: 'prompts', path: 'agents/namer.json', branch: 'main' }), 'Bound to prompts/agents/namer.json on main');
  });

  it('names the last synced commit and version, or says there is none', () => {
    assert.equal(lastSyncText({ lastSyncedCommitOid: 'a'.repeat(64), lastSyncedVersion: 3 }), `Last synced from commit ${'a'.repeat(12)} as v3.`);
    assert.equal(lastSyncText({ lastSyncedCommitOid: null, lastSyncedVersion: null }), 'Not synced yet.');
    assert.match(lastSyncText({ lastSyncedCommitOid: 'b'.repeat(64), lastSyncedVersion: null }), /since been deleted/);
  });
});

describe('capabilityDrivenBy', () => {
  const bindings = [
    { path: 'agents/namer.json', branch: 'main', capabilityId: 'cap-1', capabilityName: 'City namer' },
    { path: 'agents/namer.json', branch: 'staging', capabilityId: 'cap-2', capabilityName: 'Staging namer' },
  ];

  it('finds the capability a path drives on the branch shown, and none on another path', () => {
    assert.equal(capabilityDrivenBy(bindings, 'staging', 'agents/namer.json')?.capabilityId, 'cap-2');
    assert.equal(capabilityDrivenBy(bindings, 'main', 'agents/other.json'), null);
    assert.equal(capabilityDrivenBy(bindings, 'feature', 'agents/namer.json'), null);
    assert.equal(drivesText(bindings[0]!), 'Drives capability City namer');
  });
});

describe('syncPreviewLines', () => {
  it('lists refusals first, then what merging does to each capability', () => {
    const lines = syncPreviewLines({
      changes: [
        { capabilityId: 'c1', capabilityName: 'City namer', path: 'a.json', outcome: 'new-version' },
        { capabilityId: 'c2', capabilityName: 'Greeter', path: 'g.md', outcome: 'unchanged' },
      ],
      refusals: [{ capabilityId: 'c3', capabilityName: 'Triage', path: 't.json', message: 't.json drives capability "Triage", but it is not a JSON object.' }],
    });
    assert.deepEqual(lines.map((line) => line.tone), ['blocked', 'info', 'info']);
    assert.equal(lines[0]?.text, 't.json drives capability "Triage", but it is not a JSON object.');
    assert.equal(lines[1]?.text, 'Merging makes a new version of City namer from a.json.');
    assert.match(lines[2]?.text ?? '', /no version is made/);
  });

  it('says nothing when the merge touches no bound file', () => {
    assert.deepEqual(syncPreviewLines({ changes: [], refusals: [] }), []);
  });
});

describe('bindErrorMessage', () => {
  it('explains a known refusal and keeps the server\'s reason', () => {
    assert.equal(
      bindErrorMessage({ code: 'CAPABILITY_SYNC_FAILED', message: 'a.json drives capability "X", but the security scan blocked it (US SSN detected).' }, 'fallback'),
      'The capability cannot take this file. a.json drives capability "X", but the security scan blocked it (US SSN detected).',
    );
  });

  it('falls back to the server\'s message, then to the fallback', () => {
    assert.equal(bindErrorMessage({ code: 'SOMETHING', message: 'boom' }, 'fallback'), 'boom');
    assert.equal(bindErrorMessage(new Error(''), 'fallback'), 'fallback');
  });
});

describe('bindFormSchema', () => {
  it('requires a repository, a branch and a path, as the server does', () => {
    assert.equal(bindFormSchema.safeParse({ repositoryId: 'r', branch: 'main', path: 'a.json' }).success, true);
    assert.equal(bindFormSchema.safeParse({ repositoryId: 'r', branch: 'main', path: '' }).success, false);
    assert.equal(bindFormSchema.safeParse({ repositoryId: '', branch: 'main', path: 'a.json' }).success, false);
  });
});
