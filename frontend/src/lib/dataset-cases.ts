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

/** The query parameter of a capability's Datasets page that names the dataset whose cases it opens on. */
export const DATASET_QUERY_PARAM = 'dataset';

/** The Datasets page of `capabilityId`, opened on the cases of `datasetId`. */
export function datasetPageHref(capabilityId: string, datasetId: string): string {
  return `/app/capabilities/${encodeURIComponent(capabilityId)}/datasets?${new URLSearchParams({ [DATASET_QUERY_PARAM]: datasetId }).toString()}`;
}

/** The body of `POST /api/datasets/:id/cases` and of `PUT /api/datasets/:datasetId/cases/:caseId`. */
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

/**
 * A starting point for a new case's inputs: the fields the agent declares in its manifest's
 * input schema (`context.inputsSchema.properties`), else the fields of an input it was already
 * run on, each blanked; empty (`none`) when neither says what the agent reads.
 */
export interface InputsTemplate {
  readonly text: string;
  readonly source: 'schema' | 'run' | 'none';
}

/** What `inputsTemplate` says about where the prefilled inputs came from, for the field's hint. */
export const INPUTS_TEMPLATE_HINT: Readonly<Record<InputsTemplate['source'], string>> = {
  schema: "Prefilled with the fields of the agent's input schema; fill in their values.",
  run: "Prefilled with the fields of this capability's latest run; fill in their values.",
  none: 'Write the JSON object the agent is run on, such as {"question": "What is the capital of France?"}. This capability declares no input schema and has no run to copy the fields from.',
};

const NO_TEMPLATE: InputsTemplate = { text: '', source: 'none' };

function parseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The empty value of a JSON Schema `type`, or of the value an example holds. */
function blankOf(type: unknown): unknown {
  switch (type) {
    case 'number':
    case 'integer':
      return 0;
    case 'boolean':
      return false;
    case 'array':
      return [];
    case 'object':
      return {};
    default:
      return '';
  }
}

function typeOfValue(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'string';
  return typeof value;
}

function templateOf(fields: Array<[string, unknown]>): string {
  return JSON.stringify(Object.fromEntries(fields), null, 2);
}

/**
 * The inputs a new case of a capability starts with, from its newest `manifest` (JSON text) and
 * the inputs of its latest run (JSON text), either of which may be missing or unreadable.
 */
export function inputsTemplate(manifest: string | undefined, latestRunInputs: string | undefined): InputsTemplate {
  const parsedManifest = parseJson(manifest);
  const context = isRecord(parsedManifest) ? parsedManifest['context'] : undefined;
  const schema = isRecord(context) ? context['inputsSchema'] : undefined;
  const properties = isRecord(schema) ? schema['properties'] : undefined;
  if (isRecord(properties) && Object.keys(properties).length > 0) {
    const fields = Object.entries(properties).map(([name, property]): [string, unknown] => [name, blankOf(isRecord(property) ? property['type'] : undefined)]);
    return { text: templateOf(fields), source: 'schema' };
  }
  const example = parseJson(latestRunInputs);
  if (isRecord(example) && Object.keys(example).length > 0) {
    const fields = Object.entries(example).map(([name, value]): [string, unknown] => [name, blankOf(typeOfValue(value))]);
    return { text: templateOf(fields), source: 'run' };
  }
  return NO_TEMPLATE;
}
