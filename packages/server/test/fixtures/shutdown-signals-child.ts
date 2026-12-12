// Child process for shutdown-signals.test.ts: loads the dependency that installs
// exiting signal handlers, then installs a graceful shutdown that takes a while.
import '@strands-agents/harness';
import { handleShutdownSignals } from '../../src/infrastructure/shutdown-signals.js';

const [mode] = process.argv.slice(2);
const graceful = async (signal: string): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 100));
  process.stdout.write(`drained after ${signal}\n`);
  process.exit(0);
};
if (mode === 'handled') handleShutdownSignals((signal) => { void graceful(signal); });
else process.on('SIGTERM', () => { void graceful('SIGTERM'); });
setInterval(() => undefined, 1_000);
process.stdout.write('ready\n');
