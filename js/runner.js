// Runs a batch: n isolated runs, each a list of steps, with a worker pool.
// Knows nothing about the UI or about a specific provider.

import { makeRow } from './results.js?v=0.2.1';

// Hard limits. The UI uses the same values, and runBatch() checks them again,
// so a manipulated form cannot bypass them. (Anyone can still edit this file in
// their own browser: these limits protect against mistakes, not against intent.
// Real cost protection is the spending limit in the provider's console.)
export const LIMITS = Object.freeze({
  maxRuns: 1000,               // runs per batch
  maxConcurrency: 10,          // requests at the same time
  maxCallsPerBatch: 1000,      // real HTTP requests per batch, retries included
  maxConsecutiveFailures: 10,  // stop after this many failed steps in a row
  maxAttemptsPerStep: 5,       // first try + 4 retries
  maxBackoffMs: 30_000,        // longest wait between retries we choose ourselves
  maxRetryAfterMs: 60_000,     // longest wait we accept from a server's retry-after
});

export const STOP_REASONS = Object.freeze({
  COMPLETED: 'completed',
  ABORTED: 'stopped_by_user',
  CALL_LIMIT: 'call_limit_reached',
  FAILURES: 'too_many_consecutive_failures',
  FATAL: 'fatal_error',
});

function checkInt(name, value, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be a whole number from ${min} to ${max}.`);
  }
}

/** Waits `ms`, but wakes up early when `signal` aborts. */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Exponential backoff with jitter: ~1 s, 2 s, 4 s, 8 s … capped, ±25 % random. */
function backoffMs(attempt, baseDelayMs) {
  const base = Math.min(LIMITS.maxBackoffMs, baseDelayMs * 2 ** (attempt - 1));
  return Math.round(base * (0.75 + Math.random() * 0.5));
}

/**
 * @param {object} o
 * @param {object} o.provider    adapter, see providers/index.js
 * @param {string} o.apiKey      only passed through to provider.send
 * @param {string} o.model
 * @param {Array}  o.steps       see steps.js
 * @param {object} o.config      { prompt, system, categories } (available to steps as ctx.config)
 * @param {object} o.params      { temperature, effort, maxTokens } (null = not sent)
 * @param {number} o.runs
 * @param {number} o.concurrency
 * @param {AbortSignal} [o.signal]  user abort: also cancels requests in flight
 * @param {Function} [o.onRow]      called with every finished row
 * @param {Function} [o.onProgress] called with a status snapshot
 * @param {number} [o.baseDelayMs]  first backoff wait (tests use a small value)
 */
export async function runBatch(o) {
  const {
    provider, apiKey, model, steps, config, params,
    runs, concurrency, signal,
    onRow = () => {}, onProgress = () => {},
    baseDelayMs = 1000,
    batchId = crypto.randomUUID(),
  } = o;

  checkInt('Runs', runs, 1, LIMITS.maxRuns);
  checkInt('Parallel requests', concurrency, 1, LIMITS.maxConcurrency);
  if (!steps?.length) throw new Error('A run needs at least one step.');

  const rows = [];
  const startedAt = Date.now();
  const state = {
    nextRun: 1,
    completedRuns: 0,
    failedRuns: 0,
    callsUsed: 0,
    inFlight: 0,
    consecutiveFailures: 0,
    stopReason: null,
    stopMessage: null,
  };

  // `requests` cancels fetches in flight (only on user abort).
  // `stopping` wakes up retry waits on any stop, so the batch ends promptly.
  const requests = new AbortController();
  const stopping = new AbortController();

  function stop(reason, message) {
    if (state.stopReason) return;
    state.stopReason = reason;
    state.stopMessage = message;
    stopping.abort();
  }

  const onUserAbort = () => {
    stop(STOP_REASONS.ABORTED, 'Stopped by user.');
    requests.abort();
  };
  if (signal?.aborted) onUserAbort();
  else signal?.addEventListener('abort', onUserAbort, { once: true });

  function report() {
    onProgress({
      batchId,
      totalRuns: runs,
      completedRuns: state.completedRuns,
      failedRuns: state.failedRuns,
      callsUsed: state.callsUsed,
      maxCalls: LIMITS.maxCallsPerBatch,
      inFlight: state.inFlight,
      elapsedMs: Date.now() - startedAt,
      stopReason: state.stopReason,
      stopMessage: state.stopMessage,
    });
  }

  // Only parameters the model accepts are sent; the row records exactly those.
  function sentParams(p) {
    const caps = provider.models?.find((m) => m.id === model)?.supports;
    if (!caps) return p;
    return {
      ...p,
      temperature: caps.temperature ? p.temperature : null,
      effort: caps.effort ? p.effort : null,
    };
  }

  function rowFor(runId, step, request, stepParams, extra) {
    const sent = sentParams(stepParams);
    return makeRow({
      batch_id: batchId,
      run_id: runId,
      step_id: step.id,
      step_type: step.type,
      provider: provider.id,
      model,
      temperature: sent.temperature,
      effort: sent.effort,
      max_tokens: sent.maxTokens,
      system: request?.system || null,
      input: request?.input ?? null,
      timestamp: new Date().toISOString(),
      ...extra,
    });
  }

  /** Returns a row, or null if the step never got a result (stopped before or during the call). */
  async function runStep(runId, step, ctx) {
    const plan = step.prepare(ctx);

    // Steps that need no API call (e.g. an answer that exactly matches a category).
    if (plan.local) {
      return rowFor(runId, step, null, { temperature: null, effort: null, maxTokens: null }, {
        attempts: 0,
        ...plan.local.fields,
      });
    }

    const request = plan.request;
    const stepParams = { ...params, ...plan.params };
    let attempts = 0;
    let lastError = null;

    for (;;) {
      if (state.stopReason) {
        // Stopped while waiting for a retry: keep the failed attempts visible.
        return attempts > 0
          ? rowFor(runId, step, request, stepParams, {
            attempts,
            error: `${lastError} (not retried: ${state.stopReason})`,
            ...step.onError?.(),
          })
          : null;
      }
      if (state.callsUsed >= LIMITS.maxCallsPerBatch) {
        stop(STOP_REASONS.CALL_LIMIT, `Limit of ${LIMITS.maxCallsPerBatch} API calls per batch reached (retries count too).`);
        continue;
      }

      state.callsUsed++;
      state.inFlight++;
      attempts++;
      report();
      const t0 = performance.now();

      try {
        const res = await provider.send({
          apiKey, model, system: request.system, input: request.input, params: stepParams, signal: requests.signal,
        });
        state.inFlight--;
        state.consecutiveFailures = 0;
        return rowFor(runId, step, request, stepParams, {
          output: res.output,
          stop_reason: res.stopReason,
          attempts,
          latency_ms: Math.round(performance.now() - t0),
          input_tokens: res.usage?.inputTokens,
          output_tokens: res.usage?.outputTokens,
          ...step.parse?.(res.output, ctx),
        });
      } catch (err) {
        state.inFlight--;
        const verdict = provider.classifyError(err);
        if (verdict.abort) return null;
        lastError = verdict.message;

        if (verdict.fatal) {
          stop(STOP_REASONS.FATAL, verdict.message);
        } else if (verdict.retry && attempts < LIMITS.maxAttemptsPerStep) {
          const wait = verdict.waitMs != null
            ? Math.min(verdict.waitMs, LIMITS.maxRetryAfterMs)
            : backoffMs(attempts, baseDelayMs);
          report();
          await sleep(wait, stopping.signal);
          continue;
        }

        state.consecutiveFailures++;
        if (state.consecutiveFailures >= LIMITS.maxConsecutiveFailures) {
          stop(STOP_REASONS.FAILURES, `${LIMITS.maxConsecutiveFailures} failed steps in a row. Last error: ${verdict.message}`);
        }
        return rowFor(runId, step, request, stepParams, {
          attempts,
          latency_ms: Math.round(performance.now() - t0),
          error: verdict.message,
          ...step.onError?.(),
        });
      }
    }
  }

  /** Runs all steps of one run. Every call is isolated: no history is sent along. */
  async function runOne(runId) {
    const ctx = { runId, config, outputs: [] };
    let failed = false;
    for (const step of steps) {
      const row = await runStep(runId, step, ctx);
      if (!row) return { finished: false };
      rows.push(row);
      onRow(row);
      if (row.error) { failed = true; break; } // later steps need this step's output
      ctx.outputs.push(row.output);
    }
    return { finished: true, failed };
  }

  async function worker() {
    while (!state.stopReason && state.nextRun <= runs) {
      const runId = state.nextRun++;
      const result = await runOne(runId);
      if (result.finished) {
        state.completedRuns++;
        if (result.failed) state.failedRuns++;
      }
      report();
    }
  }

  report();
  await Promise.all(Array.from({ length: Math.min(concurrency, runs) }, worker));
  signal?.removeEventListener('abort', onUserAbort);
  if (!state.stopReason) {
    state.stopReason = STOP_REASONS.COMPLETED;
    state.stopMessage = 'All runs finished.';
  }
  report();

  return {
    batchId,
    rows,
    stopReason: state.stopReason,
    stopMessage: state.stopMessage,
    completedRuns: state.completedRuns,
    failedRuns: state.failedRuns,
    callsUsed: state.callsUsed,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
  };
}
