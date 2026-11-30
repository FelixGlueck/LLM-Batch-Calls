// Minimal test runner: open tests/index.html through a local web server.

import { toCSV, toJSON, makeRow, COLUMNS } from '../js/results.js';
import { runBatch, LIMITS, STOP_REASONS } from '../js/runner.js';
import { buildSteps } from '../js/steps.js';
import { anthropic, ProviderError, _internal } from '../js/providers/anthropic.js';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
function equal(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

// ---------- Fake provider ----------

/**
 * behave(callNumber, args) returns a result object or a verdict to fail with:
 * { fail: { retry, fatal, waitMs } }. `delayMs` simulates network time.
 */
function fakeProvider(behave = () => ({}), { delayMs = 0 } = {}) {
  const stats = { calls: 0, inFlight: 0, maxInFlight: 0, keys: new Set() };
  const provider = {
    id: 'fake',
    stats,
    async send(args) {
      stats.calls++;
      stats.keys.add(args.apiKey);
      stats.inFlight++;
      stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
      try {
        if (delayMs) {
          await new Promise((resolve, reject) => {
            const t = setTimeout(resolve, delayMs);
            args.signal.addEventListener('abort', () => {
              clearTimeout(t);
              reject(new DOMException('Aborted', 'AbortError'));
            }, { once: true });
          });
        }
        const r = behave(stats.calls, args) ?? {};
        if (r.fail) {
          const err = new Error('fake failure');
          err.verdict = { message: 'fake failure', retry: false, fatal: false, ...r.fail };
          throw err;
        }
        return { output: r.output ?? 'left', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 1 } };
      } finally {
        stats.inFlight--;
      }
    },
    classifyError(err) {
      if (err.name === 'AbortError') return { abort: true };
      return err.verdict;
    },
  };
  return provider;
}

function batch(provider, overrides = {}) {
  const config = { prompt: 'You enter a corridor. Answer only with left or right.', system: null };
  return runBatch({
    provider,
    apiKey: 'sk-test-SECRET-KEY',
    model: 'fake-model',
    steps: buildSteps(config),
    config,
    params: { temperature: null, effort: 'low', maxTokens: 100 },
    runs: 10,
    concurrency: 2,
    baseDelayMs: 1,
    ...overrides,
  });
}

// ---------- results.js ----------

test('CSV: BOM, header and CRLF line endings', () => {
  const csv = toCSV([]);
  assert(csv.startsWith('﻿'), 'missing BOM');
  equal(csv, '﻿' + COLUMNS.join(',') + '\r\n', 'empty CSV');
});

test('CSV: quotes commas, quotes and line breaks', () => {
  const csv = toCSV([makeRow({ run_id: 1, step_id: 1, output: 'a, "b"\nc' })]);
  assert(csv.includes('"a, ""b""\nc"'), `bad escaping: ${csv}`);
});

test('CSV: neutralises spreadsheet formulas in text, not in numbers', () => {
  const csv = toCSV([makeRow({ run_id: 1, step_id: 1, output: '=HYPERLINK("x")', input: '-1', input_tokens: -1 })]);
  assert(csv.includes(`"'=HYPERLINK(""x"")"`), 'formula not neutralised');
  assert(csv.includes(",'-1,"), 'leading minus in text not neutralised');
  assert(csv.includes(',-1,'), 'number was changed');
});

test('CSV: semicolon separator and empty cells for null', () => {
  const csv = toCSV([makeRow({ run_id: 1, step_id: 1, output: 'a;b' })], { delimiter: ';' });
  const line = csv.split('\r\n')[1];
  equal(line.split(';').length, COLUMNS.length + 1, 'column count (one ; inside the quoted output)');
  assert(line.includes('"a;b"'), 'separator inside value not quoted');
});

test('CSV and JSON: rows sorted by run and step', () => {
  const rows = [makeRow({ run_id: 2, step_id: 1 }), makeRow({ run_id: 1, step_id: 2 }), makeRow({ run_id: 1, step_id: 1 })];
  const json = JSON.parse(toJSON({}, rows));
  equal(json.rows.map((r) => `${r.run_id}.${r.step_id}`).join(' '), '1.1 1.2 2.1', 'order');
});

test('makeRow: every column present, unknown fields dropped', () => {
  const row = makeRow({ run_id: 1, nonsense: 'x' });
  equal(Object.keys(row).join(), COLUMNS.join(), 'columns');
  equal(row.error, null, 'missing value');
});

// ---------- runner.js ----------

test('Runner: runs every run once and sends the key only to the provider', async () => {
  const provider = fakeProvider();
  const result = await batch(provider, { runs: 25, concurrency: 3 });
  equal(result.stopReason, STOP_REASONS.COMPLETED, 'stop reason');
  equal(result.rows.length, 25, 'rows');
  equal(new Set(result.rows.map((r) => r.run_id)).size, 25, 'unique run ids');
  equal(provider.stats.calls, 25, 'calls');
  equal([...provider.stats.keys].join(), 'sk-test-SECRET-KEY', 'key passed to provider');
  const exported = toJSON({ settings: {} }, result.rows) + toCSV(result.rows);
  assert(!exported.includes('SECRET'), 'API key appears in an export');
});

test('Runner: every call is isolated (only the prompt is sent)', async () => {
  const seen = [];
  await batch(fakeProvider((n, args) => { seen.push(args.input); return { output: `answer ${n}` }; }), { runs: 5 });
  assert(seen.every((input) => input === seen[0]), 'input changed between runs');
});

test('Runner: never exceeds the parallel limit', async () => {
  const provider = fakeProvider(undefined, { delayMs: 5 });
  await batch(provider, { runs: 40, concurrency: 4 });
  equal(provider.stats.maxInFlight, 4, 'max requests at the same time');
});

test('Runner: retries, then succeeds', async () => {
  const provider = fakeProvider((n) => (n <= 2 ? { fail: { retry: true, waitMs: 0 } } : {}));
  const result = await batch(provider, { runs: 1, concurrency: 1 });
  equal(result.rows[0].attempts, 3, 'attempts');
  equal(result.rows[0].error, null, 'error');
});

test('Runner: gives up a step after the maximum attempts', async () => {
  const provider = fakeProvider(() => ({ fail: { retry: true, waitMs: 0 } }));
  const result = await batch(provider, { runs: 1, concurrency: 1 });
  equal(result.rows[0].attempts, LIMITS.maxAttemptsPerStep, 'attempts');
  assert(result.rows[0].error, 'error missing');
});

test('Runner: stops at the call limit (retries included) and keeps results', async () => {
  // Every run needs 2 calls (one failure, one success), so the limit hits at run 500.
  const provider = fakeProvider((n) => (n % 2 === 1 ? { fail: { retry: true, waitMs: 0 } } : {}));
  const result = await batch(provider, { runs: 1000, concurrency: 1 });
  equal(result.stopReason, STOP_REASONS.CALL_LIMIT, 'stop reason');
  equal(result.callsUsed, LIMITS.maxCallsPerBatch, 'calls used');
  equal(provider.stats.calls, LIMITS.maxCallsPerBatch, 'calls made');
  equal(result.completedRuns, 500, 'completed runs');
  equal(result.rows.length, 500, 'rows kept');
});

test('Runner: stops after 10 failures in a row', async () => {
  const provider = fakeProvider(() => ({ fail: { retry: false } }));
  const result = await batch(provider, { runs: 100, concurrency: 1 });
  equal(result.stopReason, STOP_REASONS.FAILURES, 'stop reason');
  equal(result.rows.length, LIMITS.maxConsecutiveFailures, 'rows');
});

test('Runner: a success resets the failure count', async () => {
  const provider = fakeProvider((n) => (n % 5 === 0 ? {} : { fail: { retry: false } }));
  const result = await batch(provider, { runs: 50, concurrency: 1 });
  equal(result.stopReason, STOP_REASONS.COMPLETED, 'stop reason');
});

test('Runner: a fatal error stops at once', async () => {
  const provider = fakeProvider(() => ({ fail: { fatal: true, message: '401 authentication_error' } }));
  const result = await batch(provider, { runs: 100, concurrency: 1 });
  equal(result.stopReason, STOP_REASONS.FATAL, 'stop reason');
  equal(provider.stats.calls, 1, 'calls');
});

test('Runner: user abort cancels requests in flight and keeps finished rows', async () => {
  const provider = fakeProvider(undefined, { delayMs: 30 });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  const result = await batch(provider, { runs: 100, concurrency: 2, signal: controller.signal });
  equal(result.stopReason, STOP_REASONS.ABORTED, 'stop reason');
  assert(result.rows.length > 0 && result.rows.length < 100, `rows: ${result.rows.length}`);
  equal(provider.stats.inFlight, 0, 'requests still running');
  assert(result.rows.every((r) => !r.error), 'aborted requests must not appear as errors');
});

test('Runner: rejects more than the limits', async () => {
  for (const overrides of [{ runs: LIMITS.maxRuns + 1 }, { concurrency: LIMITS.maxConcurrency + 1 }, { runs: 0 }, { runs: 2.5 }]) {
    let threw = false;
    try { await batch(fakeProvider(), overrides); } catch (e) { threw = e instanceof RangeError; }
    assert(threw, `no RangeError for ${JSON.stringify(overrides)}`);
  }
});

test('Runner: progress reports every run', async () => {
  const seen = [];
  await batch(fakeProvider(), { runs: 5, concurrency: 1, onProgress: (p) => seen.push(p.completedRuns) });
  equal(Math.max(...seen), 5, 'last progress');
});

// ---------- providers/anthropic.js ----------

const { buildBody, parseRetryAfter } = _internal;
const params = { temperature: 0.7, effort: 'low', maxTokens: 100 };

test('Anthropic: no temperature for models that reject it', () => {
  const body = buildBody({ model: 'claude-haiku-5-5', system: null, input: 'hi', params });
  assert(!('temperature' in body), 'temperature sent');
  equal(body.output_config?.effort, 'low', 'effort');
  assert(!('system' in body), 'empty system sent');
  assert(!('fallbacks' in body), 'fallbacks must never be sent');
});

test('Anthropic: temperature for older models, no effort for Haiku 4.5', () => {
  const body = buildBody({ model: 'claude-haiku-4-5', system: 'be brief', input: 'hi', params });
  equal(body.temperature, 0.7, 'temperature');
  assert(!('output_config' in body), 'effort sent to Haiku 4.5');
  equal(body.system, 'be brief', 'system');
  equal(body.messages.length, 1, 'only one message, no history');
});

test('Anthropic: error classification', () => {
  const c = (e) => anthropic.classifyError(e);
  const rate = c(new ProviderError('slow down', { status: 429, retryAfterMs: 2000 }));
  assert(rate.retry && rate.waitMs === 2000 && !rate.fatal, '429');
  assert(c(new ProviderError('x', { status: 529 })).retry, '529 overloaded');
  assert(c(new ProviderError('bad key', { status: 401 })).fatal, '401');
  assert(c(new ProviderError('x', { status: 404 })).fatal, '404 unknown model');
  assert(!c(new ProviderError('x', { status: 500, shouldRetry: false })).retry, 'x-should-retry: false');
  assert(c(new TypeError('Failed to fetch')).retry, 'network error');
  assert(c(new DOMException('Aborted', 'AbortError')).abort, 'abort');
});

test('Anthropic: retry-after parsing', () => {
  equal(parseRetryAfter('2'), 2000, 'seconds');
  equal(parseRetryAfter(null), null, 'missing');
  assert(parseRetryAfter(new Date(Date.now() + 5000).toUTCString()) > 3000, 'HTTP date');
});

// ---------- Run ----------

const list = document.getElementById('results');
let failed = 0;
for (const { name, fn } of tests) {
  const li = document.createElement('li');
  try {
    await fn();
    li.textContent = `✓ ${name}`;
  } catch (err) {
    failed++;
    li.textContent = `✗ ${name} — ${err.message}`;
    li.className = 'error';
  }
  list.append(li);
}
const summary = document.getElementById('summary');
summary.textContent = failed ? `${failed} of ${tests.length} tests failed.` : `All ${tests.length} tests passed.`;
summary.className = failed ? 'error' : '';
document.title = `${failed ? 'FAIL' : 'PASS'} · Tests`;
