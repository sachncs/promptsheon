import { taskInputsFromFields, type TaskInputChannel } from './task-inputs.ts';

/**
 * The input a manifest's preview asks for. A manifest that declares its inputs
 * (`context.inputsSchema`) gets one field per declared input; any other gets
 * one free-text field, sent as `input`, the value a node's `{{input}}`
 * template receives.
 */

/** One field of the preview form: the input it fills, how its value is read, and what it is for. */
export interface PreviewInputField extends TaskInputChannel {
  /** What the manifest says the input is for; empty when it says nothing. */
  description: string;
}

/** The field of a manifest that declares no inputs. */
export const FREE_TEXT_FIELD: PreviewInputField = { name: 'input', format: '', description: '' };

/** JSON Schema types whose value is sent as JSON rather than as the text typed. */
const STRUCTURED_TYPES = new Set(['object', 'array', 'number', 'integer', 'boolean']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fieldOf(name: string, declaration: unknown): PreviewInputField {
  // A bare type name (`{ ticket: 'string' }`) and a JSON Schema property (`{ ticket: { type: 'string' } }`) both declare an input.
  const declared = isRecord(declaration) ? declaration : { type: declaration };
  const type = typeof declared['type'] === 'string' ? declared['type'].toLowerCase() : '';
  const description = typeof declared['description'] === 'string' ? declared['description'] : '';
  return { name, format: STRUCTURED_TYPES.has(type) ? 'JSON' : '', description };
}

/**
 * The fields a preview of a manifest with this inputs schema asks for: the
 * schema's `properties` when it is a JSON Schema object, else its own keys as
 * a map of input to declaration; one free-text field when it declares none.
 */
export function previewFieldsOf(inputsSchema: Readonly<Record<string, unknown>>): PreviewInputField[] {
  const properties = isRecord(inputsSchema['properties'])
    ? inputsSchema['properties']
    : 'type' in inputsSchema ? {} : inputsSchema;
  const fields = Object.entries(properties).map(([name, declaration]) => fieldOf(name, declaration));
  return fields.length > 0 ? fields : [FREE_TEXT_FIELD];
}

/**
 * An example's inputs as an object: an object as it is, a string of JSON
 * object as what it parses to, and any other text as the free-text input.
 * Null when there is no example.
 */
export function exampleInputsOf(example: unknown): Record<string, unknown> | null {
  if (isRecord(example)) return example;
  if (typeof example !== 'string' || example.trim() === '') return null;
  try {
    const parsed: unknown = JSON.parse(example);
    if (isRecord(parsed)) return parsed;
  } catch {
    // Not JSON: the example is the text a person would type.
  }
  return { [FREE_TEXT_FIELD.name]: example };
}

function textOf(value: unknown): string {
  if (value === undefined || value === null) return '';
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

/**
 * The text each field starts with, from an example's inputs: the example's
 * value for the field, or, for the free-text field of an example declared
 * with other names, the example's one value when it has exactly one. Fields
 * the example does not fill start empty.
 */
export function prefilledFields(fields: readonly PreviewInputField[], example: Readonly<Record<string, unknown>> | null): Record<string, string> {
  const values = example ?? {};
  const entries = Object.entries(values);
  return Object.fromEntries(fields.map((field) => {
    if (field.name in values) return [field.name, textOf(values[field.name])];
    const only = entries.length === 1 ? entries[0] : undefined;
    return [field.name, field.name === FREE_TEXT_FIELD.name && only ? textOf(only[1]) : ''];
  }));
}

/** The inputs a preview sends for the text typed in each field. */
export function previewInputsOf(fields: readonly PreviewInputField[], values: Readonly<Record<string, string>>): Record<string, unknown> {
  return taskInputsFromFields(fields, values);
}
