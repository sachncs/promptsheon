import { z } from 'zod';

/** An eval suite as the server sends it. */
export const EvalSuiteSchema = z.object({
  id: z.string(),
  capabilityId: z.string(),
  repositoryId: z.string().nullable(),
  name: z.string(),
  description: z.string().nullable(),
  currentVersion: z.number().int().positive(),
  passThreshold: z.number().min(0).max(1),
  borderlineBand: z.number().min(0).max(1),
  createdBy: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** The answer to `POST /api/eval-suites`: the new suite and its first version. */
const CreatedEvalSuiteSchema = z.object({ suite: EvalSuiteSchema });

/** The suite out of the server's answer to creating one, or null when the answer holds no valid suite. */
export function parseCreatedEvalSuite(raw: unknown): z.infer<typeof EvalSuiteSchema> | null {
  const parsed = CreatedEvalSuiteSchema.safeParse(raw);
  return parsed.success ? parsed.data.suite : null;
}
