// Proves that the build form sends the settings a person typed, trimmed and without the blank ones, and that a
// build's settings read plainly, never showing a secret. Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { blankSettings, builtSettingText, missingSettings, quotedList, settingValuesOf } from './intent-settings.ts';

const CUTOFF = { key: 'go-live-cutoff', name: 'Go-live cutoff', secret: false };
const TOKEN = { key: 'feed-token', name: 'Feed token', secret: true };

describe('settingValuesOf', () => {
  it('sends each declared setting the person filled in, trimmed, and leaves the blank ones out', () => {
    assert.deepEqual(settingValuesOf([CUTOFF, TOKEN], { 'go-live-cutoff': ' 2026-12-01T00:00:00Z ', 'feed-token': '   ' }), { 'go-live-cutoff': '2026-12-01T00:00:00Z' });
  });

  it('ignores a value typed for a setting the plan no longer declares', () => {
    assert.deepEqual(settingValuesOf([CUTOFF], { 'go-live-cutoff': 'x', region: 'eu' }), { 'go-live-cutoff': 'x' });
  });
});

describe('blankSettings', () => {
  it('names the settings left blank, in declared order', () => {
    assert.deepEqual(blankSettings([CUTOFF, TOKEN], { 'feed-token': 't' }), ['Go-live cutoff']);
    assert.deepEqual(blankSettings([CUTOFF, TOKEN], { 'go-live-cutoff': 'c', 'feed-token': 't' }), []);
  });
});

describe('builtSettingText', () => {
  it('shows a value, hides a secret one, and says when there is none', () => {
    assert.equal(builtSettingText({ name: 'Go-live cutoff', secret: false, set: true, value: '2026-12-01T00:00:00Z' }), '2026-12-01T00:00:00Z');
    assert.equal(builtSettingText({ name: 'Feed token', secret: true, set: true, value: null }), 'Set (kept secret)');
    assert.equal(builtSettingText({ name: 'Feed token', secret: true, set: false, value: null }), 'Not set');
  });
});

describe('missingSettings and quotedList', () => {
  it('names each setting a build lacks, as one phrase', () => {
    const missing = missingSettings([
      { name: 'Go-live cutoff', secret: false, set: false, value: null },
      { name: 'Region', secret: false, set: true, value: 'eu' },
      { name: 'Feed token', secret: true, set: false, value: null },
    ]);
    assert.deepEqual(missing, ['Go-live cutoff', 'Feed token']);
    assert.equal(quotedList(missing), '"Go-live cutoff" and "Feed token"');
    assert.equal(quotedList(['A', 'B', 'C']), '"A", "B" and "C"');
    assert.equal(quotedList(['A']), '"A"');
    assert.equal(quotedList([]), '');
  });
});
