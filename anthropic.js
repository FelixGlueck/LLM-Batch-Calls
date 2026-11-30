// Anthropic adapter: calls the Messages API directly from the browser.
//
// This is the only file (together with other adapters) that ever sees the API key.
// The key is sent in the "x-api-key" header to api.anthropic.com and nowhere else.
// The page's Content-Security-Policy additionally blocks requests to any other host.

const API_URL = 'https://api.anthropic.com/v1/messages';

// Pinned API version. With the newer "2026-10-21" version, Anthropic rejects
// `temperature` on every model, so we stay on the stable version for now.
const API_VERSION = '2023-06-01';

// `supports` describes which optional parameters a model accepts.
// Current Claude models reject `temperature`; `effort` is their remaining knob.
// `typicalLatencyMs` is only used for the rough time estimate before a run.
const MODELS = [
  {
    id: 'claude-haiku-5-5',
    label: 'Claude Haiku 5.5 (fast, cheapest)',
    supports: { temperature: false, effort: true },
    typicalLatencyMs: 2500,
  },
  {
    id: 'claude-sonnet-5-5',
    label: 'Claude Sonnet 5.5',
    supports: { temperature: false, effort: true },
    typicalLatencyMs: 5000,
  },
  {
    id: 'claude-opus-5-5',
    label: 'Claude Opus 5.5 (most capable, most expensive)',
    supports: { temperature: false, effort: true },
    typicalLatencyMs: 8000,
  },
  {
    id: 'claude-sonnet-4-6',
    label: 'Claude Sonnet 4.6 (older, accepts temperature)',
    supports: { temperature: true, effort: true },
    typicalLatencyMs: 4000,
  },
  {
    id: 'claude-haiku-4-5',
    label: 'Claude Haiku 4.5 (older, accepts temperature)',
    supports: { temperature: true, effort: false },
    typicalLatencyMs: 2000,
  },
];

const EFFORT_LEVELS = ['low', 'medium', 'high'];

/** Error thrown by `send` for any non-2xx response. */
export class ProviderError extends Error {
  constructor(message, { status = null, type = null, retryAfterMs = null, shouldRetry = null } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.type = type;
    this.retryAfterMs = retryAfterMs;
    this.shouldRetry = shouldRetry; // true / false / null (server gave no hint)
  }
}

function buildBody({ model, system, input, params }) {
  const caps = MODELS.find((m) => m.id === model)?.supports ?? {};
  const body = {
    model,
    max_tokens: params.maxTokens,
    messages: [{ role: 'user', content: input }],
  };
  if (system) body.system = system;
  // Only send parameters the model accepts; everything else would be a 400.
  if (caps.temperature && params.temperature != null) body.temperature = params.temperature;
  if (caps.effort && params.effort) body.output_config = { effort: params.effort };
  // Deliberately NOT sending `fallbacks`: a silent switch to another model on refusal
  // would mix answers from different models into one measurement.
  return body;
}

function parseRetryAfter(value) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

async function send({ apiKey, model, system, input, params, signal }) {
  const res = await fetch(API_URL, {
    method: 'POST',
    signal,
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': API_VERSION,
      // Required opt-in for calls from a browser. Anthropic adds it so that nobody
      // embeds their OWN key in a public website by accident. Here every user brings
      // their own key, which is exactly the intended use. See README.
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify(buildBody({ model, system, input, params })),
  });

  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* non-JSON body, handled below */ }

  if (!res.ok) {
    const shouldRetryHeader = res.headers.get('x-should-retry');
    throw new ProviderError(
      data?.error?.message || `HTTP ${res.status}`,
      {
        status: res.status,
        type: data?.error?.type ?? null,
        retryAfterMs: parseRetryAfter(res.headers.get('retry-after')),
        shouldRetry: shouldRetryHeader === 'true' ? true : shouldRetryHeader === 'false' ? false : null,
      },
    );
  }

  // Only text blocks are the answer. Thinking blocks are empty for these models anyway.
  const output = (data?.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');

  return {
    output,
    stopReason: data?.stop_reason ?? null,
    usage: {
      inputTokens: data?.usage?.input_tokens ?? null,
      outputTokens: data?.usage?.output_tokens ?? null,
    },
  };
}

/**
 * Tells the runner what to do with an error.
 * retry: try again later; fatal: stop the whole batch (same request will fail every time).
 */
function classifyError(err) {
  if (err?.name === 'AbortError') return { abort: true, retry: false, fatal: false, message: 'Aborted' };

  // fetch() throws a TypeError for network problems (offline, DNS, CORS).
  // The browser hides the details on purpose, so we can only say "network error".
  if (err instanceof TypeError) {
    return { retry: true, fatal: false, waitMs: null, message: `Network error: ${err.message}` };
  }

  if (err instanceof ProviderError) {
    const message = `${err.status}${err.type ? ` ${err.type}` : ''}: ${err.message}`;
    // The server says explicitly whether a retry makes sense. Trust it first.
    if (err.shouldRetry === false) {
      return { retry: false, fatal: isFatalStatus(err.status), message };
    }
    if (err.shouldRetry === true || [408, 409, 429, 500, 502, 503, 504, 529].includes(err.status)) {
      return { retry: true, fatal: false, waitMs: err.retryAfterMs, message };
    }
    return { retry: false, fatal: isFatalStatus(err.status), message };
  }

  return { retry: false, fatal: false, message: String(err?.message ?? err) };
}

// Bad request, bad key, no permission, unknown model, request too large:
// every run uses the same request, so all of them would fail the same way.
function isFatalStatus(status) {
  return [400, 401, 403, 404, 413].includes(status);
}

export const anthropic = {
  id: 'anthropic',
  label: 'Anthropic',
  apiHost: new URL(API_URL).host,
  keyHint: 'sk-ant-…',
  keyUrl: 'https://console.anthropic.com/settings/keys',
  models: MODELS,
  effortLevels: EFFORT_LEVELS,
  temperatureRange: { min: 0, max: 1, step: 0.1, default: 1 },
  send,
  classifyError,
};

// Exported for tests only.
export const _internal = { buildBody, parseRetryAfter };
