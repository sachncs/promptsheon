/**
 * What a dataset case is, as the console writes and shows it. A case's
 * inputs are the JSON object the agent is run on. Its expected value is JSON
 * when it parses as JSON and is otherwise the expected answer text, so
 * `Paris` and `"Paris"` both expect an agent to answer Paris; the scorer reads
 * it by the same rule.
 */

/** What the console tells a person about sealed datasets. */
export const SEALED_DATASET_EXPLANATION =
  'A sealed dataset is a held-out test: only admins can see its cases or change it, and evaluation results on it are withheld from everyone else, so whoever builds an agent cannot tune it to the cases that grade it.';

/** The body of `POST /api/datasets/:id/cases`. */
export interface CasePayload {
  inputs: string;
  expected: string;
  description?: string;
}

/** A case ready to send, or the field that is wrong and why. */
export type CaseDraft =
  | { readonly ok: true; readonly payload: CasePayload }
  | { readonly ok: false; readonly field: 'inputs' | 'expected'; readonly message: string };

function parsesAsJsonObject(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

/**
 * The case a person typed: inputs must be a JSON object; the expected value
 * is sent exactly as typed (trimmed), never re-encoded, so a JSON string
 * stays a JSON string and plain text stays the answer text.
 */
export function caseDraft(inputs: string, expected: string, description: string): CaseDraft {
  const inputsText = inputs.trim();
  if (!parsesAsJsonObject(inputsText)) {
    return { ok: false, field: 'inputs', message: 'Inputs must be a JSON object, such as {"question": "What is the capital of France?"}.' };
  }
  const expectedText = expected.trim();
  if (expectedText.length === 0) {
    return { ok: false, field: 'expected', message: 'Write the answer the agent should give, such as Paris.' };
  }
  const note = description.trim();
  return { ok: true, payload: { inputs: inputsText, expected: expectedText, ...(note ? { description: note } : {}) } };
}

/** How a stored expected value reads: the answer text, or structured JSON. */
export type ExpectedView = { readonly kind: 'text' | 'json'; readonly text: string };

/** A stored expected value as the console shows it: a JSON string or plain text as its text, other JSON as written. */
export function expectedView(raw: string): ExpectedView {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { kind: 'text', text: raw };
  }
  return typeof value === 'string' ? { kind: 'text', text: value } : { kind: 'json', text: raw };
}
