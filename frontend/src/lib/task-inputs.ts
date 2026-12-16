/** One input channel of an intent, as the task form needs it: its name and the format the intent declared. */
export interface TaskInputChannel {
  name: string;
  format: string;
}

/** An intent declares a channel's value as JSON by starting its format with "JSON" (`JSON: {review_id: string, ...}`). */
const JSON_FORMAT = /^\s*json\b/i;

/**
 * The inputs of a task from the text typed for each of the intent's input
 * channels. A channel whose format declares JSON carries the value the text
 * parses to, so the agent receives `{"new_review": {...}}` rather than the
 * JSON again inside a string; when the text is not JSON it is sent as typed.
 * Every other channel carries its text.
 */
export function taskInputsFromFields(channels: readonly TaskInputChannel[], fields: Readonly<Record<string, string>>): Record<string, unknown> {
  return Object.fromEntries(channels.map((channel) => {
    const text = fields[channel.name] ?? '';
    return [channel.name, JSON_FORMAT.test(channel.format) ? parsedOrText(text) : text];
  }));
}

function parsedOrText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}
