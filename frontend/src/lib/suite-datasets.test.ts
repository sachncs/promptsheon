// Proves how an eval suite's page offers its datasets and decides whether it can run them.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { datasetChoices, pickedChanged, runReleaseLabel, suiteRunBlocker, togglePicked } from './suite-datasets.ts';

const open = { id: 'd-open', name: 'first', sealed: false };
const heldOut = { id: 'd-sealed', name: 'held-out', sealed: true };
const other = { id: 'd-other', name: 'second', sealed: false };
const release = { capabilityVersion: 2, environment: 'staging', status: 'rolled_back' };

describe('datasetChoices', () => {
  it('lists the suite\'s datasets first, in its order, then the rest of the capability\'s', () => {
    const choices = datasetChoices([open, heldOut, other], [other, open], true);
    assert.deepEqual(choices.map(({ id, picked }) => [id, picked]), [['d-other', true], ['d-open', true], ['d-sealed', false]]);
  });

  it('locks sealed datasets for members who are not admins, whether picked or not', () => {
    assert.deepEqual(datasetChoices([open, heldOut], [heldOut], false).map(({ id, locked }) => [id, locked]), [['d-sealed', true], ['d-open', false]]);
    assert.equal(datasetChoices([heldOut], [], true)[0]?.locked, false);
  });

  it('keeps a picked dataset the list no longer has', () => {
    assert.deepEqual(datasetChoices([], [open], false).map(({ id }) => id), ['d-open']);
  });
});

describe('togglePicked and pickedChanged', () => {
  it('adds at the end and removes in place', () => {
    assert.deepEqual(togglePicked(['a', 'b'], 'c'), ['a', 'b', 'c']);
    assert.deepEqual(togglePicked(['a', 'b', 'c'], 'b'), ['a', 'c']);
  });

  it('counts a new order as a change', () => {
    assert.equal(pickedChanged(['a', 'b'], ['a', 'b']), false);
    assert.equal(pickedChanged(['a', 'b'], ['b', 'a']), true);
    assert.equal(pickedChanged(['a'], ['a', 'b']), true);
  });
});

describe('suiteRunBlocker', () => {
  it('needs a dataset, then a release', () => {
    assert.equal(suiteRunBlocker({ datasets: [], release, isAdmin: true }), 'Pick at least one dataset for the suite to run.');
    assert.match(suiteRunBlocker({ datasets: [open], release: null, isAdmin: true }) ?? '', /no release to run yet/);
  });

  it('lets only admins run a sealed dataset', () => {
    assert.equal(suiteRunBlocker({ datasets: [open, heldOut], release, isAdmin: false }), 'held-out is sealed: only an admin can run this suite.');
    assert.equal(suiteRunBlocker({ datasets: [open, heldOut], release, isAdmin: true }), null);
    assert.equal(suiteRunBlocker({ datasets: [open], release, isAdmin: false }), null);
  });
});

describe('runReleaseLabel', () => {
  it('names the version, environment and status in words', () => {
    assert.equal(runReleaseLabel(release), 'v2 · staging (rolled back)');
  });
});
