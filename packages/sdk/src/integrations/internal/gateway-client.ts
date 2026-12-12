/**
 * The client every framework integration shares for the Promptsheon gateway's
 * OpenAI-compatible `POST /v1/chat/completions`: one request builder, one
 * response check, one server-sent-events reader and one error type, so the
 * integrations differ only in how they adapt their framework's shapes.
 */

/** Where the gateway is and how to authenticate to it. */
export interface GatewayConnection {
  /** Base URL of the Promptsheon server, e.g. `https://promptsheon.example.com`. */
  gatewayUrl: string;
  /** Organization-scoped API key, sent as a bearer token. */
  apiKey: string;
  /** Extra request headers, such as a trace id. */
  headers?: Record<string, string> | undefined;
}

/** One chat message in the OpenAI shape the gateway accepts. */
export interface GatewayChatMessage {
  role: 'system' | 'developer' | 'user' | 'assistant';
  content: string | Array<{ type: 'text'; text: string }>;
}

/**
 * A chat completions request. Optional fields left undefined are not sent.
 * The gateway refuses sampling controls it cannot honour (any `top_p` other
 * than 1, penalties other than 0, stop sequences) with a 422 rather than
 * ignoring them.
 */
export interface GatewayChatRequest {
  model: string;
  messages: GatewayChatMessage[];
  /** Promptsheon extension: the provider to route to; the server's configured one when omitted. */
  provider?: string | undefined;
  temperature?: number | undefined;
  max_tokens?: number | undefined;
  top_p?: number | undefined;
  frequency_penalty?: number | undefined;
  presence_penalty?: number | undefined;
  stop?: string[] | undefined;
}

/** Token usage of one completion. */
export interface GatewayUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

/** A buffered chat completion. */
export interface GatewayChatCompletion {
  id: string;
  created: number;
  model: string;
  text: string;
  /** OpenAI `finish_reason`: `stop`, `length` or `content_filter`. */
  finishReason: string;
  usage: GatewayUsage;
}

/** One event of a streamed completion: text, the finish reason, or the usage report. */
export type GatewayStreamEvent =
  | { type: 'text'; text: string }
  | { type: 'finish'; finishReason: string }
  | { type: 'usage'; usage: GatewayUsage };

/**
 * A failed gateway call: the HTTP status, and the gateway's error `code`,
 * `type` and `param` when its body carried them. A stream that failed after
 * it started has status 200.
 */
export class PromptsheonGatewayError extends Error {
  readonly status: number;
  readonly code: string;
  readonly type: string | undefined;
  readonly param: string | undefined;

  constructor(init: { status: number; code: string; message: string; type?: string | undefined; param?: string | undefined }) {
    super(`promptsheon gateway ${init.status} ${init.code}: ${init.message}`);
    this.name = 'PromptsheonGatewayError';
    this.status = init.status;
    this.code = init.code;
    this.type = init.type;
    this.param = init.param;
  }
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(value: JsonObject, name: string): string | undefined {
  const field = value[name];
  return typeof field === 'string' ? field : undefined;
}

function numberField(value: JsonObject, name: string): number | undefined {
  const field = value[name];
  return typeof field === 'number' && Number.isFinite(field) ? field : undefined;
}

function malformed(status: number, what: string): PromptsheonGatewayError {
  return new PromptsheonGatewayError({ status, code: 'MALFORMED_RESPONSE', message: `the gateway sent ${what}` });
}

function usageOf(value: unknown): GatewayUsage | undefined {
  if (!isObject(value)) return undefined;
  const prompt = numberField(value, 'prompt_tokens');
  const completion = numberField(value, 'completion_tokens');
  const total = numberField(value, 'total_tokens');
  return prompt === undefined || completion === undefined || total === undefined
    ? undefined
    : { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total };
}

/** The error a gateway `{ error: { code, message, type, param } }` body describes, if it is one. */
function errorOf(status: number, body: unknown): PromptsheonGatewayError | undefined {
  if (!isObject(body) || !isObject(body['error'])) return undefined;
  const error = body['error'];
  return new PromptsheonGatewayError({
    status,
    code: stringField(error, 'code') ?? 'GATEWAY_ERROR',
    message: stringField(error, 'message') ?? 'no detail',
    type: stringField(error, 'type'),
    param: stringField(error, 'param'),
  });
}

/** The gateway's OpenAI-compatible route, relative to the server's base URL. */
const CHAT_COMPLETIONS_PATH = '/v1/chat/completions';

/**
 * The chat completions URL under the gateway URL: the path goes on the gateway
 * URL's own path, so a server mounted under a prefix is reached there and a
 * query on the gateway URL (a proxy's routing or auth parameter) is kept rather
 * than swallowing the path. A fragment is never sent.
 *
 * @throws TypeError when `gatewayUrl` is not a URL.
 */
function endpointOf(connection: GatewayConnection): string {
  let url: URL;
  try {
    url = new URL(connection.gatewayUrl);
  } catch {
    // Neither the URL nor the parser's error, which quotes it, is passed on: its query may carry a credential.
    throw new TypeError('gatewayUrl is not a valid URL');
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}${CHAT_COMPLETIONS_PATH}`;
  url.hash = '';
  return url.href;
}

async function post(connection: GatewayConnection, body: JsonObject, signal: AbortSignal | undefined): Promise<Response> {
  const response = await fetch(endpointOf(connection), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${connection.apiKey}`,
      ...connection.headers,
    },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  if (response.ok) return response;
  const text = await response.text().catch(() => '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  throw errorOf(response.status, parsed)
    ?? new PromptsheonGatewayError({ status: response.status, code: 'GATEWAY_ERROR', message: text.slice(0, 200) || response.statusText });
}

/**
 * Sends a buffered chat completion and returns its text, finish reason and
 * usage.
 *
 * @throws PromptsheonGatewayError when the gateway refuses or fails the call, or answers in a shape it does not document.
 */
export async function createChatCompletion(connection: GatewayConnection, request: GatewayChatRequest, signal?: AbortSignal): Promise<GatewayChatCompletion> {
  const response = await post(connection, { ...request, stream: false }, signal);
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw malformed(response.status, 'a body that is not JSON');
  }
  if (!isObject(body) || !Array.isArray(body['choices'])) throw malformed(response.status, 'a completion without choices');
  const choice: unknown = body['choices'][0];
  const message = isObject(choice) ? choice['message'] : undefined;
  const usage = usageOf(body['usage']);
  const id = stringField(body, 'id');
  const model = stringField(body, 'model');
  const created = numberField(body, 'created');
  if (!isObject(choice) || !isObject(message) || !usage || id === undefined || model === undefined || created === undefined) {
    throw malformed(response.status, 'an incomplete completion');
  }
  return {
    id,
    created,
    model,
    text: stringField(message, 'content') ?? '',
    finishReason: stringField(choice, 'finish_reason') ?? 'stop',
    usage,
  };
}

/** The `data:` payloads of a server-sent-events body, one per event. */
async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let data: string[] = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split(/\r\n|\n|\r/);
      buffer = done ? '' : lines.pop() ?? '';
      for (const line of lines) {
        if (line === '') {
          if (data.length > 0) yield data.join('\n');
          data = [];
        } else if (line.startsWith('data:')) {
          data.push(line.slice(5).trimStart());
        }
      }
      if (done) break;
    }
    if (data.length > 0) yield data.join('\n');
  } finally {
    // Stops the download when the consumer stops reading early.
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/**
 * Streams a chat completion: text deltas as they arrive, then the finish
 * reason, then the usage report. Ends only on the gateway's `data: [DONE]`.
 *
 * @throws PromptsheonGatewayError when the gateway refuses the call, reports a
 *   failure mid-stream (status 200), or the stream ends before `[DONE]`.
 */
export async function* streamChatCompletion(connection: GatewayConnection, request: GatewayChatRequest, signal?: AbortSignal): AsyncGenerator<GatewayStreamEvent> {
  const response = await post(connection, { ...request, stream: true, stream_options: { include_usage: true } }, signal);
  if (!response.body) throw malformed(response.status, 'an empty stream');
  for await (const data of sseData(response.body)) {
    if (data === '[DONE]') return;
    let chunk: unknown;
    try {
      chunk = JSON.parse(data);
    } catch {
      throw malformed(response.status, 'a stream event that is not JSON');
    }
    const failure = errorOf(response.status, chunk);
    if (failure) throw failure;
    if (!isObject(chunk) || !Array.isArray(chunk['choices'])) throw malformed(response.status, 'a stream chunk without choices');
    const choice: unknown = chunk['choices'][0];
    if (isObject(choice)) {
      const delta = choice['delta'];
      const text = isObject(delta) ? stringField(delta, 'content') : undefined;
      if (text) yield { type: 'text', text };
      const finishReason = stringField(choice, 'finish_reason');
      if (finishReason) yield { type: 'finish', finishReason };
    }
    const usage = usageOf(chunk['usage']);
    if (usage) yield { type: 'usage', usage };
  }
  throw new PromptsheonGatewayError({ status: response.status, code: 'STREAM_TRUNCATED', message: 'the stream ended before [DONE]' });
}
