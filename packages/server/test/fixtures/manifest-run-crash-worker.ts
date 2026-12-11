// Child process for dag-durable-resume.test.ts: runs manifest-run jobs and hangs in the model call of one node until killed.
import { manifestRunWorker } from '../helpers/crash-steps.js';

const [dbPath, markerPath, hangIn] = process.argv.slice(2);
if (!dbPath || !markerPath || !hangIn) throw new Error('usage: manifest-run-crash-worker <dbPath> <markerPath> <hangInNode>');
manifestRunWorker(dbPath, 'doomed-worker', markerPath, hangIn).worker.start();
