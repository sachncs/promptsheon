import { classifyHttpStatus } from '../llm/provider-error.js';

/** Longest summary kept of a failure that is not a recognised provider error. */
const MAX_SUMMARY_CHARS = 200;
/** What an absolute server path is shown as. */
const PATH_PLACEHOLDER = '[server path]';

/**
 * Absolute file paths: a POSIX path of at least three segments (so an API
 * route such as `/v1/messages` is left alone) or a Windows drive path. The
 * look-behind keeps the path part of a URL (`https://host/a/b/c`) intact.
 */
const ABSOLUTE_PATH = /(?<![\w:/.~-])\/(?:[\w.@+~-]+\/){2,}[\w.@+~-]*|\b[A-Za-z]:\\(?:[^\\\s"';]+\\)+[^\\\s"';]*/g;
/** How the executor names the node a failure happened in. */
const NODE_PREFIX = /^node (\S+) failed: /;
/** A provider that answered with an error status, as the provider clients word it: `Anthropic responded 501: {…}`. */
const PROVIDER_STATUS = /\b([A-Z][\w-]*(?: [A-Z][\w-]*)*) responded (\d{3})\b/;
/** A provider that could not be reached, as the provider clients word it: `Anthropic request failed: …`. */
const PROVIDER_UNREACHABLE = /\b([A-Z][\w-]*(?: [A-Z][\w-]*)*) request failed\b/;

/** Why a provider's error status stopped the run, in words. */
function statusPhrase(provider: string, status: number): string {
  switch (classifyHttpStatus(status)) {
    case 'unsupported': return `${provider} refused the request (HTTP ${status})`;
    case 'auth': return `${provider} rejected the model credentials (HTTP ${status}); check the model provider settings`;
    case 'rate_limited': return `${provider} was rate limiting requests (HTTP ${status}); try again later`;
    case 'overloaded': return `${provider} was overloaded (HTTP ${status}); try again later`;
    case 'timeout': return `${provider} took too long to answer (HTTP ${status})`;
    case 'client_error': return `${provider} rejected the request (HTTP ${status})`;
    default: return `${provider} had an internal error (HTTP ${status}); try again later`;
  }
}

/** A run's failure as a person reads it: one plain sentence, and the full message for whoever wants it. */
export interface RunFailure {
  /** One plain sentence without provider payloads or server paths. */
  summary: string;
  /** The whole failure message, server paths removed; absent when it says no more than `summary`. */
  detail?: string;
}

/** The message with every absolute server path replaced, so where the server keeps its files is never shown. */
export function withoutServerPaths(message: string): string {
  return message.replace(ABSOLUTE_PATH, PATH_PLACEHOLDER);
}

/**
 * Describe why a run did not complete. A model provider's error (its HTTP
 * status and raw body, which may name server paths) becomes one sentence
 * saying which provider refused and why, with the body kept as the detail.
 * Any other failure is already a short sentence of the platform's own, and
 * is kept as it is, its first line and at most 200 characters.
 */
export function describeRunFailure(message: string): RunFailure {
  const detail = withoutServerPaths(message.trim());
  const node = NODE_PREFIX.exec(detail)?.[1];
  const where = node ? `step ${node}` : 'the agent';
  const status = PROVIDER_STATUS.exec(detail);
  if (status?.[1] && status[2]) {
    return { summary: `${where} got no answer from the model, because ${statusPhrase(status[1], Number(status[2]))}`, detail };
  }
  const unreachable = PROVIDER_UNREACHABLE.exec(detail);
  if (unreachable?.[1]) return { summary: `${where} got no answer from the model, because ${unreachable[1]} could not be reached`, detail };
  const firstLine = detail.split('\n', 1)[0] ?? '';
  const summary = firstLine.length > MAX_SUMMARY_CHARS ? `${firstLine.slice(0, MAX_SUMMARY_CHARS)}…` : firstLine;
  return summary === detail ? { summary } : { summary, detail };
}
