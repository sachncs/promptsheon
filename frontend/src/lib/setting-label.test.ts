// Proves that a setting without a label of its own is shown in plain words, not as its raw key.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { settingLabel } from './setting-label.ts';

describe('settingLabel', () => {
  it('names the area, then the rest of the key as a phrase', () => {
    assert.equal(settingLabel('otl.sample_ratio'), 'Telemetry: Sample ratio');
    assert.equal(settingLabel('llm.anthropicApiKey'), 'Model provider: Anthropic API key');
    assert.equal(settingLabel('llm.anthropic.api_key_ref'), 'Model provider: Anthropic API key ref');
  });

  it('reads an unknown area from its own words', () => {
    assert.equal(settingLabel('billing.monthlyCapUsd'), 'Billing: Monthly cap USD');
  });

  it('reads a key of one segment as that phrase, and keeps a key with no words as it is', () => {
    assert.equal(settingLabel('maintenance_mode'), 'Maintenance mode');
    assert.equal(settingLabel('...'), '...');
  });
});
