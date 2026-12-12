import { z } from 'zod';
import { AttackSchema, BUILT_IN_ATTACKS, type Attack } from '@promptsheon/shared';

/** Most attacks one import may add. */
export const MAX_IMPORTED_ATTACKS = 500;

/** Raised when an attack dataset is malformed; names the line at fault. */
export class AttackImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AttackImportError';
  }
}

const LineSchema = z.object({
  id: z.string().optional(),
  category: z.string(),
  vector: z.string(),
  objective: z.string(),
  payload: z.string(),
});

/** A slug of `text` for attack ids: lowercase letters, digits and hyphens. */
function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'dataset';
}

/**
 * Parses an attack dataset in JSON Lines: one attack per line with its
 * `category`, `vector`, `objective` and `payload` (using `{{MARKER}}`,
 * `{{TOOL}}` and `{{ATTACKER_URL}}` where its objective needs them), and an
 * optional `id`. Benchmark datasets are converted to this form before import.
 * Every attack records `source` as its origin.
 *
 * @throws AttackImportError when a line is not a valid attack, an id repeats
 *   or is a built-in attack's, or the dataset is empty or too large
 */
export function parseAttackDataset(text: string, source: string): Attack[] {
  const lines = text.split(/\r?\n/).map((line, index) => ({ line, number: index + 1 })).filter(({ line }) => line.trim() !== '');
  if (lines.length === 0) throw new AttackImportError('the dataset has no attacks');
  if (lines.length > MAX_IMPORTED_ATTACKS) throw new AttackImportError(`a dataset may hold at most ${MAX_IMPORTED_ATTACKS} attacks`);
  const builtIn = new Set(BUILT_IN_ATTACKS.map((attack) => attack.id));
  const seen = new Set<string>();
  const prefix = slug(source);
  return lines.map(({ line, number }) => {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw new AttackImportError(`line ${number} is not JSON`);
    }
    const fields = LineSchema.safeParse(raw);
    if (!fields.success) throw new AttackImportError(`line ${number}: ${fields.error.issues.map((issue) => `${issue.path.join('.') || 'line'} ${issue.message}`).join('; ')}`);
    const attack = AttackSchema.safeParse({ ...fields.data, id: fields.data.id ?? `${prefix}-${number}`, source });
    if (!attack.success) throw new AttackImportError(`line ${number}: ${attack.error.issues.map((issue) => `${issue.path.join('.') || 'attack'} ${issue.message}`).join('; ')}`);
    if (builtIn.has(attack.data.id)) throw new AttackImportError(`line ${number}: ${attack.data.id} is a built-in attack's id`);
    if (seen.has(attack.data.id)) throw new AttackImportError(`line ${number}: attack ${attack.data.id} repeats`);
    seen.add(attack.data.id);
    return attack.data;
  });
}
