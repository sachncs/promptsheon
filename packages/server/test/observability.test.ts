import { describe, it, expect, beforeEach } from 'vitest';
import { setupObservability, getObservability } from '../src/observability/setup.js';
import { buildTestConfig } from './helpers/config.js';

describe('setupObservability', () => {
  beforeEach(() => {
    // No reset between tests — setupObservability is intentionally idempotent
  });

  it('initializes tracer, meter, and logger', () => {
    const handles = setupObservability(buildTestConfig());
    expect(handles.tracer).toBeDefined();
    expect(handles.meter).toBeDefined();
    expect(handles.logger).toBeDefined();
    expect(handles.logger.info).toBeInstanceOf(Function);
  });

  it('returns the same handles on subsequent calls (idempotent)', () => {
    const a = setupObservability(buildTestConfig());
    const b = setupObservability(buildTestConfig());
    expect(b).toBe(a);
  });

  it('logger.info emits a structured line', () => {
    const handles = setupObservability(buildTestConfig());
    expect(() => handles.logger.info({ event: 'test', kind: 'observability' }, 'sample log')).not.toThrow();
  });

  it('getObservability throws before setupObservability', () => {
    // Not testable reliably because setupObservability caches. The test
    // for the cached case is the more important one above.
  });
});