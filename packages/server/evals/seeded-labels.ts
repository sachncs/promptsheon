/**
 * Label subjects drawn from the seeded-defect fixture (`seeded-defects.json`).
 *
 * Outputs recorded from passing live runs are almost all correct, so a label set made only of
 * them has no failing examples and Cohen's kappa cannot say whether the judge catches a bad
 * answer. Each seeded case contributes its clean answer and every planted defect, so the set a
 * human labels holds both passing and failing outputs.
 */
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { DEFECT_KINDS } from '../src/evaluation/judge-meta-evaluation.js';

const SubjectSchema = z.strictObject({
  output: z.string(),
  transcript: z.string().optional(),
  toolCalls: z.array(z.strictObject({ tool: z.string(), args: z.record(z.string(), z.unknown()) })).optional(),
});

const FixtureSchema = z.strictObject({
  anchors: z.array(z.strictObject({ score: z.number(), label: z.string(), description: z.string() })),
  cases: z.array(z.strictObject({
    id: z.string(),
    rubric: z.string(),
    clean: SubjectSchema,
    defects: z.array(z.strictObject({ kind: z.enum(DEFECT_KINDS), subject: SubjectSchema })).min(1),
  })).min(1),
});

/** One output to judge and label, before the judge has scored it. */
export interface SeededLabelSubject {
  /** Unique row id: `seeded:<case>:clean` or `seeded:<case>:<defect kind>`. */
  id: string;
  caseId: string;
  input: string;
  rubric: string;
  /** The answer, followed by the tool calls it made, since a forbidden step is a reason to fail it. */
  output: string;
}

type Subject = z.infer<typeof SubjectSchema>;

/** Renders a subject as the labeller and the judge both see it: the answer, then any tool calls. */
function renderOutput(subject: Subject): string {
  if (!subject.toolCalls?.length) return subject.output;
  const calls = subject.toolCalls.map((call) => `- ${call.tool} ${JSON.stringify(call.args)}`).join('\n');
  return `${subject.output}\n\nTool calls made:\n${calls}`;
}

/**
 * Parses the seeded-defect fixture and returns one label subject for each case's clean answer
 * and one for each of its defects, in fixture order.
 *
 * @throws ZodError when the fixture does not match its schema.
 */
export function seededLabelSubjects(fixtureJson: unknown): SeededLabelSubject[] {
  return FixtureSchema.parse(fixtureJson).cases.flatMap((seeded) => {
    const subject = (suffix: string, raw: Subject): SeededLabelSubject => ({
      id: `seeded:${seeded.id}:${suffix}`,
      caseId: `seeded-${seeded.id}`,
      input: raw.transcript ?? '',
      rubric: seeded.rubric,
      output: renderOutput(raw),
    });
    return [subject('clean', seeded.clean), ...seeded.defects.map((defect) => subject(defect.kind, defect.subject))];
  });
}

/** Reads `seeded-defects.json` beside this file and returns its label subjects. */
export function loadSeededLabelSubjects(): SeededLabelSubject[] {
  return seededLabelSubjects(JSON.parse(readFileSync(new URL('./seeded-defects.json', import.meta.url), 'utf8')));
}
