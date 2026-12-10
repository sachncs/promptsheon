import { describe, it, expect, afterEach, vi } from 'vitest';
import { loadAuditReplicaConfig } from '../src/config/env.js';
import { validateAuditReplicaConfig } from '../src/config/validate.js';

const TOKEN = 'r'.repeat(32);

describe('loadAuditReplicaConfig', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is disabled with no token by default', () => {
    vi.stubEnv('PROMPTSHEON_AUDIT_REPLICA', '');
    vi.stubEnv('PROMPTSHEON_AUDIT_REPLICA_INGEST_TOKEN', '');
    expect(loadAuditReplicaConfig()).toEqual({ enabled: false });
  });

  it('reads replica mode and the ingest token', () => {
    vi.stubEnv('PROMPTSHEON_AUDIT_REPLICA', 'true');
    vi.stubEnv('PROMPTSHEON_AUDIT_REPLICA_INGEST_TOKEN', TOKEN);
    expect(loadAuditReplicaConfig()).toEqual({ enabled: true, ingestToken: TOKEN });
  });

  it('rejects a malformed replica flag', () => {
    vi.stubEnv('PROMPTSHEON_AUDIT_REPLICA', 'sometimes');
    expect(() => loadAuditReplicaConfig()).toThrow('PROMPTSHEON_AUDIT_REPLICA must be a boolean');
  });
});

describe('validateAuditReplicaConfig', () => {
  it('accepts a primary with no replica settings', () => {
    expect(() => validateAuditReplicaConfig({ enabled: false }, 'production')).not.toThrow();
  });

  it('accepts a replica with a long enough token', () => {
    expect(() => validateAuditReplicaConfig({ enabled: true, ingestToken: TOKEN }, 'production')).not.toThrow();
  });

  it('refuses to boot a production replica without an ingest token', () => {
    expect(() => validateAuditReplicaConfig({ enabled: true }, 'production'))
      .toThrow('PROMPTSHEON_AUDIT_REPLICA_INGEST_TOKEN is required');
  });

  it('allows a development replica without a token, which then serves no ingest route', () => {
    expect(() => validateAuditReplicaConfig({ enabled: true }, 'development')).not.toThrow();
  });

  it('rejects a short ingest token', () => {
    expect(() => validateAuditReplicaConfig({ enabled: true, ingestToken: 'short' }, 'development'))
      .toThrow('at least 32 characters');
  });

  it('rejects an ingest token on a server that is not a replica', () => {
    expect(() => validateAuditReplicaConfig({ enabled: false, ingestToken: TOKEN }, 'development'))
      .toThrow('PROMPTSHEON_AUDIT_REPLICA');
  });
});
