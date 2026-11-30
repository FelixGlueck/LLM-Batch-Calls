// Connects the page to the logic. Contains no provider- or API-specific code.

import { providers, getProvider } from './providers/index.js';
import { runBatch, LIMITS, STOP_REASONS } from './runner.js';
import { buildSteps } from './steps.js';
import { toCSV, toJSON, download } from './results.js';

const APP_VERSION = '0.1.0';
const TABLE_MAX_ROWS = 200; // the page shows the newest rows; exports contain all
// Rough multipliers for the time estimate: more effort = more thinking = slower.
const EFFORT_TIME_FACTOR = { low: 1, medium: 1.6, high: 2.5 };

const $ = (id) => document.getElementById(id);
const el = {
  settings: $('settings'),
  provider: $('provider'),
  model: $('model'),
  apiKey: $('api-key'),
  providerHost: $('provider-host'),
  keyLink: $('key-link'),
  clearKey: $('clear-key'),
  prompt: $('prompt'),
  system: $('system'),
  runs: $('runs'),
  runsRange: $('runs-range'),
  runsHint: $('runs-hint'),
  effortField: $('effort-field'),
  effort: $('effort'),
  temperatureField: $('temperature-field'),
  temperature: $('temperature'),
  paramHint: $('param-hint'),
  concurrency: $('concurrency'),
  maxTokens: $('max-tokens'),
  estimate: $('estimate'),
  formError: $('form-error'),
  start: $('start'),
  stop: $('stop'),
  status: $('status'),
  progress: $('progress'),
  statusLine: $('status-line'),
  stopMessage: $('stop-message'),
  resultsCard: $('results-card'),
  exportCsv: $('export-csv'),
  exportJson: $('export-json'),
  csvDelimiter: $('csv-delimiter'),
  tableNote: $('table-note'),
  rows: $('rows'),
};

// State of the current / last batch. The API key is deliberately NOT stored here.
let rows = [];
let meta = null;
let abortController = null;
let running = false;
let renderQueued = false;

// ---------- Setup ----------

function fillSelect(select, items) {
  select.replaceChildren(...items.map(({ value, label }) => new Option(label, value)));
}

function currentProvider() { return getProvider(el.provider.value); }
function currentModel() { return currentProvider().models.find((m) => m.id === el.model.value); }

function onProviderChange() {
  const p = currentProvider();
  fillSelect(el.model, p.models.map((m) => ({ value: m.id, label: m.label })));
  fillSelect(el.effort, p.effortLevels.map((e) => ({ value: e, label: e })));
  el.effort.value = p.effortLevels[0];
  el.temperature.min = p.temperatureRange.min;
  el.temperature.max = p.temperatureRange.max;
  el.temperature.step = p.temperatureRange.step;
  el.temperature.value = p.temperatureRange.default;
  el.apiKey.placeholder = p.keyHint;
  el.keyLink.href = p.keyUrl;
  el.providerHost.textContent = p.apiHost;
  onModelChange();
}

function onModelChange() {
  const caps = currentModel().supports;
  el.effortField.hidden = !caps.effort;
  el.temperatureField.hidden = !caps.temperature;
  el.paramHint.textContent = caps.temperature
    ? ''
    : 'This model does not accept temperature, so it always samples at its default. Effort controls how much it thinks.';
  el.paramHint.hidden = !el.paramHint.textContent;
  updateEstimate();
}

// ---------- Runs: number field and slider stay in sync ----------

function onRunsInput(source) {
  const raw = Number(source.value);
  if (source === el.runsRange) el.runs.value = raw;
  else if (Number.isFinite(raw)) el.runsRange.value = Math.min(Math.max(raw, 1), LIMITS.maxRuns);

  const tooMany = raw > LIMITS.maxRuns;
  el.runsHint.classList.toggle('warn', tooMany);
  el.runsHint.textContent = tooMany
    ? `${LIMITS.maxRuns} is the maximum per batch. Larger values are not possible.`
    : `1 to ${LIMITS.maxRuns} runs per batch. More is not possible.`;
  updateEstimate();
}

function onRunsChange() {
  // When leaving the field, snap to a valid value so the slider and field agree.
  const value = Math.round(Number(el.runs.value));
  const clamped = Number.isFinite(value) ? Math.min(Math.max(value, 1), LIMITS.maxRuns) : 1;
  el.runs.value = clamped;
  onRunsInput(el.runs);
}

// ---------- Estimate ----------

function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${String(s % 60).padStart(2, '0')} s`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}

function estimateMs(runs, concurrency) {
  const model = currentModel();
  const factor = model.supports.effort ? EFFORT_TIME_FACTOR[el.effort.value] ?? 1 : 1;
  return Math.ceil(runs / concurrency) * model.typicalLatencyMs * factor;
}

function updateEstimate() {
  const runs = Number(el.runs.value);
  const concurrency = Number(el.concurrency.value);
  if (!(runs >= 1 && runs <= LIMITS.maxRuns && concurrency >= 1 && concurrency <= LIMITS.maxConcurrency)) {
    el.estimate.textContent = 'Enter valid numbers to see an estimate.';
    return;
  }
  el.estimate.textContent =
    `${runs} API calls (more if retries are needed, at most ${LIMITS.maxCallsPerBatch}). ` +
    `Rough time: about ${formatDuration(estimateMs(runs, concurrency))}.`;
}

// ---------- Validation ----------

function readSettings() {
  const model = currentModel();
  const s = {
    provider: el.provider.value,
    model: model.id,
    prompt: el.prompt.value,
    system: el.system.value.trim() ? el.system.value : null,
    runs: Number(el.runs.value),
    concurrency: Number(el.concurrency.value),
    temperature: model.supports.temperature ? Number(el.temperature.value) : null,
    effort: model.supports.effort ? el.effort.value : null,
    maxTokens: Number(el.maxTokens.value),
  };
  const errors = [];
  if (!el.apiKey.value.trim()) errors.push('Enter an API key.');
  if (!s.prompt.trim()) errors.push('Enter a prompt.');
  if (!Number.isInteger(s.runs) || s.runs < 1 || s.runs > LIMITS.maxRuns) errors.push(`Runs must be 1 to ${LIMITS.maxRuns}.`);
  if (!Number.isInteger(s.concurrency) || s.concurrency < 1 || s.concurrency > LIMITS.maxConcurrency) errors.push(`Parallel requests must be 1 to ${LIMITS.maxConcurrency}.`);
  if (!Number.isInteger(s.maxTokens) || s.maxTokens < 16 || s.maxTokens > 64000) errors.push('Max tokens must be 16 to 64000.');
  if (s.temperature !== null) {
    const { min, max } = currentProvider().temperatureRange;
    if (!(s.temperature >= min && s.temperature <= max)) errors.push(`Temperature must be ${min} to ${max}.`);
  }
  return { settings: s, errors };
}

// ---------- Running ----------

async function start() {
  const { settings, errors } = readSettings();
  el.formError.hidden = errors.length === 0;
  el.formError.textContent = errors.join(' ');
  if (errors.length) return;

  rows = [];
  meta = {
    app: 'llm-batch-playground',
    app_version: APP_VERSION,
    batch_id: null,
    started_at: new Date().toISOString(),
    finished_at: null,
    stop_reason: null,
    stop_message: null,
    settings: {
      provider: settings.provider,
      model: settings.model,
      prompt: settings.prompt,
      system: settings.system,
      runs: settings.runs,
      concurrency: settings.concurrency,
      temperature: settings.temperature,
      effort: settings.effort,
      max_tokens: settings.maxTokens,
    },
    totals: null,
    limits: LIMITS,
  };
  setRunning(true);
  renderTable();

  abortController = new AbortController();
  const preEstimate = estimateMs(settings.runs, settings.concurrency);

  try {
    const result = await runBatch({
      provider: getProvider(settings.provider),
      apiKey: el.apiKey.value.trim(), // read once, passed through, never stored
      model: settings.model,
      steps: buildSteps(settings),
      config: { prompt: settings.prompt, system: settings.system },
      params: { temperature: settings.temperature, effort: settings.effort, maxTokens: settings.maxTokens },
      runs: settings.runs,
      concurrency: settings.concurrency,
      signal: abortController.signal,
      onRow: (row) => { rows.push(row); queueRender(); },
      onProgress: (p) => { meta.batch_id = p.batchId; showProgress(p, preEstimate); },
    });
    Object.assign(meta, {
      batch_id: result.batchId,
      finished_at: result.finishedAt,
      stop_reason: result.stopReason,
      stop_message: result.stopMessage,
      totals: { completed_runs: result.completedRuns, failed_runs: result.failedRuns, api_calls: result.callsUsed },
    });
    showFinished(result);
  } catch (err) {
    el.stopMessage.textContent = `Could not start: ${err.message}`;
    el.stopMessage.className = 'bad';
  } finally {
    if (el.clearKey.checked) el.apiKey.value = '';
    abortController = null;
    setRunning(false);
    renderTable();
  }
}

function setRunning(on) {
  running = on;
  el.settings.disabled = on;
  el.start.disabled = on;
  el.stop.disabled = !on;
  el.status.hidden = false;
  if (on) {
    el.stopMessage.textContent = '';
    el.stopMessage.className = '';
  }
}

function showProgress(p, preEstimate) {
  el.progress.max = p.totalRuns;
  el.progress.value = p.completedRuns;
  const remaining = p.completedRuns > 0
    ? (p.elapsedMs / p.completedRuns) * (p.totalRuns - p.completedRuns)
    : Math.max(0, preEstimate - p.elapsedMs);
  const parts = [
    `Run ${p.completedRuns} of ${p.totalRuns}`,
    `${p.failedRuns} ${p.failedRuns === 1 ? 'error' : 'errors'}`,
    `${p.callsUsed} of ${p.maxCalls} API calls used`,
    `${formatDuration(p.elapsedMs)} elapsed`,
  ];
  if (!p.stopReason) parts.push(`about ${formatDuration(remaining)} left`);
  el.statusLine.textContent = parts.join(' · ');
}

const STOP_TEXT = {
  [STOP_REASONS.COMPLETED]: (r) => `Finished: ${r.completedRuns} runs done.`,
  [STOP_REASONS.ABORTED]: (r) => `Stopped by you after ${r.completedRuns} runs. Results so far are kept below.`,
  [STOP_REASONS.CALL_LIMIT]: (r) => `Stopped after ${r.completedRuns} runs: the limit of ${LIMITS.maxCallsPerBatch} API calls per batch was reached (retries count too). Results so far are kept below.`,
  [STOP_REASONS.FAILURES]: (r) => `Stopped after ${r.completedRuns} runs: ${LIMITS.maxConsecutiveFailures} failures in a row. ${r.stopMessage.replace(/^.*?Last error: /, 'Last error: ')} Results so far are kept below.`,
  [STOP_REASONS.FATAL]: (r) => `Stopped: the API rejected the request (${r.stopMessage}). It would fail the same way for every run, so the batch was stopped. Check key, model and settings.`,
};

function showFinished(result) {
  el.stopMessage.textContent = STOP_TEXT[result.stopReason](result);
  el.stopMessage.className = result.stopReason === STOP_REASONS.COMPLETED && result.failedRuns === 0 ? 'ok' : 'bad';
}

// ---------- Results table ----------

function queueRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; renderTable(); });
}

function cell(text, className) {
  const td = document.createElement('td');
  if (className) td.className = className;
  // textContent, never innerHTML: model output is untrusted and must not become HTML.
  if (className === 'output') {
    const div = document.createElement('div');
    div.textContent = text ?? '';
    td.append(div);
  } else {
    td.textContent = text ?? '';
  }
  return td;
}

function renderTable() {
  el.resultsCard.hidden = rows.length === 0;
  const newest = rows.slice(-TABLE_MAX_ROWS).reverse();
  el.rows.replaceChildren(...newest.map((r) => {
    const tr = document.createElement('tr');
    tr.append(
      cell(r.run_id, 'num'),
      cell(r.output, 'output'),
      cell(r.stop_reason),
      cell(r.attempts, 'num'),
      cell(r.latency_ms != null ? `${(r.latency_ms / 1000).toFixed(1)} s` : '', 'num'),
      cell(r.error, 'err'),
    );
    return tr;
  }));
  el.tableNote.textContent = rows.length > TABLE_MAX_ROWS
    ? `Showing the newest ${TABLE_MAX_ROWS} of ${rows.length} rows. The exports contain all rows.`
    : `${rows.length} ${rows.length === 1 ? 'row' : 'rows'}, newest first. Exports are sorted by run.`;
}

function exportName(ext) {
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  return `llm-batch_${meta?.settings.model ?? 'results'}_${stamp}.${ext}`;
}

// ---------- Events ----------

fillSelect(el.provider, providers.map((p) => ({ value: p.id, label: p.label })));
el.provider.addEventListener('change', onProviderChange);
el.model.addEventListener('change', onModelChange);
el.effort.addEventListener('change', updateEstimate);
el.concurrency.addEventListener('input', updateEstimate);
el.runs.addEventListener('input', () => onRunsInput(el.runs));
el.runs.addEventListener('change', onRunsChange);
el.runsRange.addEventListener('input', () => onRunsInput(el.runsRange));
el.start.addEventListener('click', start);
el.stop.addEventListener('click', () => abortController?.abort());
el.exportCsv.addEventListener('click', () => {
  download(exportName('csv'), toCSV(rows, { delimiter: el.csvDelimiter.value }), 'text/csv;charset=utf-8');
});
el.exportJson.addEventListener('click', () => {
  download(exportName('json'), toJSON(meta, rows), 'application/json');
});

// Warn before closing the tab while a batch runs: the results would be lost.
window.addEventListener('beforeunload', (event) => {
  if (running) event.preventDefault();
});

onProviderChange();
