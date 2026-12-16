// Proves every page of a capability is linked from its section navigation, and the right one is marked current.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { describe, it } from 'node:test';
import { activeCapabilitySection, CAPABILITY_SECTIONS, capabilitySectionHref } from './capability-sections.ts';

const CAPABILITY_ROUTE_DIR = new URL('../app/app/capabilities/[capabilityId]/', import.meta.url);

describe('CAPABILITY_SECTIONS', () => {
  it("links every page under a capability's route, so none is reachable only by typing its URL", () => {
    const pages = readdirSync(CAPABILITY_ROUTE_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    const linked = CAPABILITY_SECTIONS.map((section) => section.segment).filter(Boolean).sort();
    assert.deepEqual(linked, pages);
  });
});

describe('capabilitySectionHref', () => {
  it("puts the overview at the capability's own page and each section below it", () => {
    assert.equal(capabilitySectionHref('cap-1', ''), '/app/capabilities/cap-1');
    assert.equal(capabilitySectionHref('cap-1', 'executions'), '/app/capabilities/cap-1/executions');
  });
});

describe('activeCapabilitySection', () => {
  it('marks the section the path shows', () => {
    assert.equal(activeCapabilitySection('/app/capabilities/cap-1', 'cap-1')?.label, 'Overview');
    assert.equal(activeCapabilitySection('/app/capabilities/cap-1/eval', 'cap-1')?.label, 'Evaluations');
    assert.equal(activeCapabilitySection('/app/capabilities/cap-1/datasets/ds-9', 'cap-1')?.label, 'Datasets');
  });

  it("marks nothing on another capability's page or an unknown section", () => {
    assert.equal(activeCapabilitySection('/app/capabilities/cap-10/eval', 'cap-1'), null);
    assert.equal(activeCapabilitySection('/app/capabilities/cap-1/unknown', 'cap-1'), null);
  });
});
