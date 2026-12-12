// Child process for log-destination.test.ts: logs to a destination that refuses
// every write, then exits. A logger that hangs or crashes here would do the same
// to the server when its log disk fills.
import { openSync } from 'node:fs';
import pino from 'pino';
import { resilientLogDestination } from '../../src/observability/setup.js';

const [mode, refusingFile] = process.argv.slice(2);
if (!refusingFile) throw new Error('usage: log-destination-child <resilient|default> <file>');
// Opened read-only, so every write to it fails.
const fd = openSync(refusingFile, 'r');
const logger = pino(mode === 'resilient' ? resilientLogDestination(fd) : pino.destination({ dest: fd }));
for (let line = 0; line < 100; line++) logger.info({ line }, 'a line the destination refuses');
setTimeout(() => {
  process.stderr.write('logged\n');
  process.exit(0);
}, 50);
