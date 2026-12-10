import { describe, expect, it } from 'vitest';
import { buildChaosConfig } from '../src/composition.js';
import { ChaosConfig } from '../src/hardening/chaos.js';
import { buildTestConfig } from './helpers/config.js';

describe('chaos composition', () => {
  it('builds no failure-injection registry unless chaos testing is enabled', () => {
    expect(buildChaosConfig(buildTestConfig())).toBeUndefined();
  });

  it('builds a registry when chaos testing is enabled', () => {
    const config = buildTestConfig();
    const enabled = { ...config, server: { ...config.server, chaosEnabled: true } };
    expect(buildChaosConfig(enabled)).toBeInstanceOf(ChaosConfig);
  });
});
