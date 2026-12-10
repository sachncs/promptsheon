import { fileURLToPath } from 'node:url';

/** Root of the recorded Claude exchanges the server tests replay. */
export const CLAUDE_CASSETTES = fileURLToPath(new URL('../claude-cassettes/', import.meta.url));

/** Exchanges replayed by the run-wide endpoint every test reaches by default. */
export const SHARED_CLAUDE_CASSETTES = `${CLAUDE_CASSETTES}shared/`;
