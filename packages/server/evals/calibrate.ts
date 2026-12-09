/**
 * Computes judge-vs-human agreement from evals/labels/to-label.jsonl.
 *
 *   pnpm eval:calibrate
 *
 * Offline. Reports kappa as pending until a human has filled `humanLabel`.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { calibrate, renderCalibration, type LabelRow } from './calibration.js';

const LABELS_PATH = fileURLToPath(new URL('./labels/to-label.jsonl', import.meta.url));

const LabelRowSchema = z.strictObject({
  id: z.string(),
  caseId: z.string(),
  input: z.string(),
  rubric: z.string(),
  output: z.string(),
  judgeScore: z.number(),
  judgePassed: z.boolean(),
  judgeReasoning: z.string(),
  humanLabel: z.enum(['pass', 'fail']).nullable(),
});

/** Parses a JSONL label file; throws with the line number on a malformed row. */
export function parseLabelRows(text: string): LabelRow[] {
  return text.split('\n').filter((line) => line.trim() !== '').map((line, index) => {
    const parsed = LabelRowSchema.safeParse(JSON.parse(line));
    if (!parsed.success) throw new Error(`to-label.jsonl line ${index + 1}: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
    return parsed.data;
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(renderCalibration(calibrate(parseLabelRows(readFileSync(LABELS_PATH, 'utf8')))));
}
