import { describe, expect, it, vi } from 'vitest';
import { CanaryRollbackMonitor } from '../src/scheduler/canary-rollback-monitor.js';
import type { CanaryRollbackService } from '../src/application/canary-rollback-service.js';
import type { ReleaseRepo } from '../src/repos/release.js';

describe('CanaryRollbackMonitor', () => {
  it('keeps assessing the remaining releases when one assessment throws', async () => {
    const releases = { listCanaryReleases: () => [
      { releaseId: 'bad', organizationId: 'o1' },
      { releaseId: 'good', organizationId: 'o1' },
    ] } as unknown as ReleaseRepo;
    const assess = vi.fn((releaseId: string) => {
      if (releaseId === 'bad') throw new Error('boom');
      return { action: 'rolled_back', releaseId };
    });
    const logger = { info: vi.fn(), error: vi.fn() };
    const monitor = new CanaryRollbackMonitor(releases, { assess } as unknown as CanaryRollbackService, logger);

    await monitor.poll();

    expect(assess).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ releaseId: 'bad' }), 'canary assessment failed');
    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ releaseId: 'good' }), 'canary release automatically rolled back');
  });
});
