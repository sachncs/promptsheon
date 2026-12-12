// Preloaded into the server process (`node --import`) by the load, soak and
// fault harnesses. It samples what can only be read from inside the process
// (heap, active handles, event-loop delay) and appends one JSON line per
// interval to LOAD_PROBE_FILE. It never writes to stdout, adds one unref'd
// timer, and is inert when LOAD_PROBE_FILE is unset, so it does not change how
// the server behaves. Product code never imports it.

import { appendFileSync } from 'node:fs';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

const DEFAULT_INTERVAL_MS = 1_000;
const NANOSECONDS_PER_MILLISECOND = 1e6;

const probeFile = process.env['LOAD_PROBE_FILE'];
if (probeFile) {
  const intervalMs = Number.parseInt(process.env['LOAD_PROBE_INTERVAL_MS'] ?? '', 10) || DEFAULT_INTERVAL_MS;
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  let lastUtilization = performance.eventLoopUtilization();

  const sample = () => {
    const memory = process.memoryUsage();
    const handles = {};
    for (const type of process.getActiveResourcesInfo()) handles[type] = (handles[type] ?? 0) + 1;
    const utilization = performance.eventLoopUtilization(lastUtilization);
    lastUtilization = performance.eventLoopUtilization();
    const line = {
      t: Date.now(),
      rss: memory.rss,
      heapUsed: memory.heapUsed,
      heapTotal: memory.heapTotal,
      external: memory.external,
      arrayBuffers: memory.arrayBuffers,
      handles,
      eventLoopDelayMs: {
        p50: delay.percentile(50) / NANOSECONDS_PER_MILLISECOND,
        p99: delay.percentile(99) / NANOSECONDS_PER_MILLISECOND,
        max: delay.max / NANOSECONDS_PER_MILLISECOND,
      },
      eventLoopUtilization: utilization.utilization,
    };
    delay.reset();
    try {
      appendFileSync(probeFile, `${JSON.stringify(line)}\n`);
    } catch {
      // A full or vanished disk must not take the server down with its probe.
    }
  };

  setInterval(sample, intervalMs).unref();
  // A harness can ask for a sample on demand (for example right after a forced GC).
  process.on('SIGUSR2', () => {
    globalThis.gc?.();
    sample();
  });
}
