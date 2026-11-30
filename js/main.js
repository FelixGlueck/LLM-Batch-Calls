// Connects the page to the logic. Contains no provider- or API-specific code.

import { providers, getProvider } from './providers/index.js?v=0.2.1';
import { runBatch, LIMITS, STOP_REASONS } from './runner.js?v=0.2.1';
import { buildSteps, parseCategories, NA, MAX_CATEGORIES, MAX_CATEGORY_LENGTH } from './steps.js?v=0.2.1';
import { toCSV, toJSON, download, summarizeRuns, isEmptyAnswer, RUN_COLUMNS } from './results.js?v=0.2.1';
import { distribution } from './stats.js?v=0.2.1';

const APP_VERSION = '0.2.1';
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
  categories: $('categories'),
  runs: $('runs'),
  runsRange: $('runs-range'),
  runsHint: $('runs-hint'),
  effortField: $('effort-field'),
  effort: $('effort'),
  temperatureField: $('temperature-field'),
  temperature: $('temperature'),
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
  statsCard: $('stats-card'),
  statsNote: $('stats-note'),
  chart: $('chart'),
  copyStats: $('copy-stats'),
  copyStatus: $('copy-status'),
  resultsCard: $('results-card'),
  exportCsv: $('export-csv'),
  exportJson: $('export-json'),
  csvDelimiter: $('csv-delimiter'),
  rows: $('rows'),
};

// ---------- Safety net: never leave the user with a silent, frozen page ----------

const RELOAD_HINT = 'Reload the page with Ctrl+F5 (Cmd+Shift+R on Mac). Results you already exported are safe.';

function showUnexpectedError(err) {
  console.error(err);
  const text = `Something went wrong: ${err?.message ?? err}. ${RELOAD_HINT}`;
  let box = el.formError;
  if (!box) {
    // The page itself is not what this script expects; show the message anyway.
    box = document.createElement('p');
    box.className = 'error';
    document.body.prepend(box);
  }
  box.textContent = text;
  box.hidden = false;
}

window.addEventListener('error', (event) => showUnexpectedError(event.error ?? event.message));
window.addEventListener('unhandledrejection', (event) => showUnexpectedError(event.reason));

// If index.html and this script come from different versions (e.g. one of them from
// the browser cache), some elements are missing. Say so instead of failing later.
const missing = Object.entries(el).filter(([, node]) => !node).map(([name]) => name);
if (missing.length) {
  throw new Error(`the page and its script do not match (missing: ${missing.join(', ')}), probably old files in the browser cache`);
}

// State of the current / last batch. The API key is deliberately NOT stored here.
let rows = [];
let meta = null;
let batchCategories = [];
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
  // Show only the parameters this model accepts. Each one has its own explanation.
  const caps = currentModel().supports;
  el.effortField.hidden = !caps.effort;
  el.temperatureField.hidden = !caps.temperature;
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

function estimateMs(runs, concurrency, withCategories) {
  const model = currentModel();
  const factor = model.supports.effort ? EFFORT_TIME_FACTOR[el.effort.value] ?? 1 : 1;
  // Sorting calls are short; assume they add about half a call per run.
  return Math.ceil(runs / concurrency) * model.typicalLatencyMs * factor * (withCategories ? 1.5 : 1);
}

function updateEstimate() {
  const runs = Number(el.runs.value);
  const concurrency = Number(el.concurrency.value);
  if (!(runs >= 1 && runs <= LIMITS.maxRuns && concurrency >= 1 && concurrency <= LIMITS.maxConcurrency)) {
    el.estimate.textContent = 'Enter valid numbers to see an estimate.';
    return;
  }
  const withCategories = parseCategories(el.categories.value).length > 0;
  const calls = withCategories
    ? `${runs} to ${runs * 2} API calls (one per run, plus one to sort each answer that is not exactly a category)`
    : `${runs} API calls`;
  let text = `${calls}, more if retries are needed. Limit: ${LIMITS.maxCallsPerBatch} per batch. ` +
    `Rough time: about ${formatDuration(estimateMs(runs, concurrency, withCategories))}.`;
  if (withCategories && runs * 2 > LIMITS.maxCallsPerBatch) {
    text += ` If every answer needs a sorting call, the limit is reached after about ${Math.floor(LIMITS.maxCallsPerBatch / 2)} runs.`;
  }
  el.estimate.textContent = text;
}

// ---------- Validation ----------

function readSettings() {
  const model = currentModel();
  const s = {
    provider: el.provider.value,
    model: model.id,
    prompt: el.prompt.value,
    system: el.system.value.trim() ? el.system.value : null,
    categories: parseCategories(el.categories.value),
    runs: Number(el.runs.value),
    concurrency: Number(el.concurrency.value),
    temperature: model.supports.temperature ? Number(el.temperature.value) : null,
    effort: model.supports.effort ? el.effort.value : null,
    maxTokens: Number(el.maxTokens.value),
  };
  const errors = [];
  if (!el.apiKey.value.trim()) errors.push('Enter an API key.');
  if (!s.prompt.trim()) errors.push('Enter a prompt.');
  if (s.categories.length - 1 > MAX_CATEGORIES) errors.push(`At most ${MAX_CATEGORIES} categories.`);
  if (s.categories.some((c) => c.length > MAX_CATEGORY_LENGTH)) errors.push(`Categories can have at most ${MAX_CATEGORY_LENGTH} characters.`);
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

/** Start button. Any unexpected error ends in a visible message and a usable page. */
async function start() {
  try {
    await runFromForm();
  } catch (err) {
    showUnexpectedError(err);
    if (el.clearKey.checked) el.apiKey.value = '';
    if (running) {
      abortController?.abort();
      abortController = null;
      setRunning(false);
    }
  }
}

async function runFromForm() {
  const { settings, errors } = readSettings();
  el.formError.hidden = errors.length === 0;
  el.formError.textContent = errors.join(' ');
  if (errors.length) return;

  rows = [];
  batchCategories = settings.categories;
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
      categories: settings.categories,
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
  render();

  abortController = new AbortController();
  const preEstimate = estimateMs(settings.runs, settings.concurrency, settings.categories.length > 0);

  try {
    const result = await runBatch({
      provider: getProvider(settings.provider),
      apiKey: el.apiKey.value.trim(), // read once, passed through, never stored
      model: settings.model,
      steps: buildSteps(settings),
      config: { prompt: settings.prompt, system: settings.system, categories: settings.categories },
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
    render();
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
  [STOP_REASONS.CALL_LIMIT]: (r) => `Stopped after ${r.completedRuns} runs: the limit of ${LIMITS.maxCallsPerBatch} API calls per batch was reached (retries and sorting calls count too). Results so far are kept below.`,
  [STOP_REASONS.FAILURES]: (r) => `Stopped after ${r.completedRuns} runs: ${LIMITS.maxConsecutiveFailures} failures in a row. ${r.stopMessage.replace(/^.*?Last error: /, 'Last error: ')} Results so far are kept below.`,
  [STOP_REASONS.FATAL]: (r) => `Stopped: the API rejected the request (${r.stopMessage}). It would fail the same way for every run, so the batch was stopped. Check key, model and settings.`,
};

function showFinished(result) {
  el.stopMessage.textContent = STOP_TEXT[result.stopReason](result);
  el.stopMessage.className = result.stopReason === STOP_REASONS.COMPLETED && result.failedRuns === 0 ? 'ok' : 'bad';
}

// ---------- Results: table and chart ----------

function queueRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; render(); });
}

// textContent, never innerHTML: model output is untrusted and must not become HTML.
function cell(text, className) {
  const td = document.createElement('td');
  if (className) td.className = className;
  td.textContent = text ?? '';
  return td;
}

function answerCell(text) {
  const td = document.createElement('td');
  td.className = 'output';
  const div = document.createElement('div');
  if (isEmptyAnswer(text)) {
    div.textContent = NA;
    div.className = 'na';
    div.title = 'The model returned no text. See the stop reason.';
  } else {
    div.textContent = text;
  }
  td.append(div);
  return td;
}

function render() {
  const runs = summarizeRuns(rows, { categories: batchCategories });
  el.resultsCard.hidden = runs.length === 0;
  el.statsCard.hidden = runs.length === 0;
  renderTable(runs);
  renderChart(runs);
}

function renderTable(runs) {
  el.rows.closest('table').classList.toggle('no-categories', batchCategories.length === 0);
  // Sorted by run number. Runs that are still waiting simply appear when they finish.
  el.rows.replaceChildren(...runs.map((r) => {
    const tr = document.createElement('tr');
    const category = cell(r.category, 'cat-col');
    if (r.category === NA) category.classList.add('na');
    tr.append(cell(r.run_id, 'num'), answerCell(r.answer), category, cell(r.stop_reason), cell(r.error, 'err'));
    return tr;
  }));
}

const percent = (x) => x.toLocaleString(undefined, { style: 'percent', maximumFractionDigits: 1 });

function renderChart(runs) {
  const dist = distribution(runs, { categories: batchCategories });
  el.statsNote.textContent = dist.mode === 'categories'
    ? `${dist.n} runs, sorted into your categories.`
    : `${dist.n} runs, grouped by identical answers (ignoring case and punctuation): ${dist.distinct} different. Define answer categories to group similar answers.`;

  el.chart.replaceChildren(...dist.items.map((it) => {
    const row = document.createElement('div');
    row.className = 'bar-row' + (it.isNA ? ' na' : '');
    const label = document.createElement('div');
    label.className = 'bar-label';
    label.textContent = it.label;
    label.title = it.label;
    const track = document.createElement('div');
    track.className = 'bar-track';
    track.title = `95 % range: ${percent(it.low)} to ${percent(it.high)}`;
    const fill = document.createElement('div');
    fill.className = 'bar-fill';
    fill.style.width = `${it.share * 100}%`;
    const ci = document.createElement('div');
    ci.className = 'bar-ci';
    ci.style.left = `${it.low * 100}%`;
    ci.style.width = `${(it.high - it.low) * 100}%`;
    track.append(fill, ci);
    const value = document.createElement('div');
    value.className = 'bar-value';
    value.textContent = `${it.count} (${percent(it.share)})`;
    row.append(label, track, value);
    return row;
  }));
}

/** Tab-separated table: pastes into Excel as cells, numbers in the viewer's locale. */
function statsAsTSV() {
  const runs = summarizeRuns(rows, { categories: batchCategories });
  const dist = distribution(runs, { categories: batchCategories });
  const lines = [['Category', 'Count', 'Share', '95% range from', '95% range to'].join('\t')];
  for (const it of dist.items) {
    lines.push([it.label.replace(/[\t\r\n]+/g, ' '), it.count, percent(it.share), percent(it.low), percent(it.high)].join('\t'));
  }
  lines.push(['Total', dist.n, percent(1), '', ''].join('\t'));
  return lines.join('\n');
}

function exportName(ext) {
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  return `llm-batch_${meta?.settings.model ?? 'results'}_${stamp}.${ext}`;
}

function exportCSV() {
  const columns = batchCategories.length
    ? RUN_COLUMNS
    : RUN_COLUMNS.filter((c) => c !== 'category' && c !== 'category_method');
  const csv = toCSV(summarizeRuns(rows, { categories: batchCategories }), {
    columns,
    delimiter: el.csvDelimiter.value,
    naColumns: ['answer', 'category'],
  });
  download(exportName('csv'), csv, 'text/csv;charset=utf-8');
}

// ---------- Events ----------

fillSelect(el.provider, providers.map((p) => ({ value: p.id, label: p.label })));
el.provider.addEventListener('change', onProviderChange);
el.model.addEventListener('change', onModelChange);
el.effort.addEventListener('change', updateEstimate);
el.concurrency.addEventListener('input', updateEstimate);
el.categories.addEventListener('input', updateEstimate);
el.runs.addEventListener('input', () => onRunsInput(el.runs));
el.runs.addEventListener('change', onRunsChange);
el.runsRange.addEventListener('input', () => onRunsInput(el.runsRange));
el.start.addEventListener('click', start);
el.stop.addEventListener('click', () => abortController?.abort());
el.exportCsv.addEventListener('click', exportCSV);
el.exportJson.addEventListener('click', () => {
  download(exportName('json'), toJSON(meta, rows), 'application/json');
});
el.copyStats.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(statsAsTSV());
    el.copyStatus.textContent = 'Copied. Paste it into Excel.';
  } catch {
    el.copyStatus.textContent = 'Copying is blocked by the browser. Use the CSV export instead.';
  }
});

// Warn before closing the tab while a batch runs: the results would be lost.
window.addEventListener('beforeunload', (event) => {
  if (running) event.preventDefault();
});

onProviderChange();
