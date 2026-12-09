import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');

/**
 * Reads ANTHROPIC_API_KEY from the environment or the repo `.env`. The value
 * is returned to the caller only; nothing here logs or persists it.
 *
 * @throws Error when no key is configured.
 */
export function readApiKey(): string {
  const fromEnv = process.env['ANTHROPIC_API_KEY'];
  if (fromEnv) return fromEnv;
  const line = readFileSync(join(REPO_ROOT, '.env'), 'utf8').split('\n').find((candidate) => candidate.startsWith('ANTHROPIC_API_KEY='));
  const key = line?.slice('ANTHROPIC_API_KEY='.length).trim().replace(/^["']|["']$/g, '');
  if (!key) throw new Error('ANTHROPIC_API_KEY is not set in the environment or the repo .env');
  return key;
}
