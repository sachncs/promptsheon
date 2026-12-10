// Child process for worker-crash.test.ts: runs one worker that hangs in step B until it is killed.
import { crashSteps, crashWorker } from '../helpers/crash-steps.js';

const [dbPath, markerPath] = process.argv.slice(2);
if (!dbPath || !markerPath) throw new Error('usage: crash-worker <dbPath> <markerPath>');
crashWorker(dbPath, 'doomed-worker', crashSteps(markerPath, true)).worker.start();
