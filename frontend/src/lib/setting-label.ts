/** Words an admin reads in capitals, wherever they appear in a setting's key. */
const ACRONYMS: Readonly<Record<string, string>> = {
  api: 'API', aws: 'AWS', id: 'ID', llm: 'LLM', otel: 'OpenTelemetry', otl: 'telemetry', pii: 'PII', sso: 'SSO', url: 'URL', usd: 'USD',
};

/** What each area of settings is called, by the first segment of its key. */
const AREAS: Readonly<Record<string, string>> = {
  audit: 'Audit',
  eval: 'Evaluation',
  llm: 'Model provider',
  observability: 'Observability',
  otl: 'Telemetry',
  release: 'Releases',
  retention: 'Data retention',
  security: 'Security',
};

/** The words of one key segment: `sample_ratio`, `sample-ratio` and `sampleRatio` all read "sample ratio". */
function wordsOf(segment: string): string[] {
  return segment
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s_-]+/)
    .filter((word) => word.length > 0)
    .map((word) => ACRONYMS[word.toLowerCase()] ?? word.toLowerCase());
}

function capitalised(text: string): string {
  return text.length === 0 ? text : text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * A setting's name in plain words, for a setting the settings page has no
 * label of its own for: its area, then the rest of its key as a phrase.
 * `otl.sample_ratio` reads "Telemetry: Sample ratio", `llm.anthropicApiKey`
 * reads "Model provider: Anthropic API key". A key of one segment is only
 * that phrase. The raw key stays the setting's identity; this is only how it
 * is shown.
 */
export function settingLabel(key: string): string {
  const [area = '', ...rest] = key.split('.');
  const phrase = capitalised(rest.flatMap(wordsOf).join(' '));
  if (rest.length === 0 || phrase.length === 0) return capitalised(wordsOf(area).join(' ')) || key;
  const areaName = AREAS[area.toLowerCase()] ?? capitalised(wordsOf(area).join(' '));
  return `${areaName}: ${phrase}`;
}
