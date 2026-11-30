// Result rows (one per step), run summaries (one per run) and the exports.
//
// JSON export: every step as it happened (full detail, raw values).
// CSV export:  one row per run, the important columns first, for spreadsheets.

import { NA } from './steps.js?v=0.2.1';

/** Columns of a step row (JSON export). */
export const COLUMNS = [
  'batch_id',        // one ID per batch, so exports from several batches can be merged
  'run_id',          // 1..n within the batch
  'step_id',         // 1..m within the run
  'step_type',       // "generate" or "classify"
  'provider',
  'model',
  'temperature',     // null if not sent (current Claude models do not accept it)
  'effort',          // null if not sent
  'max_tokens',
  'system',
  'input',
  'output',          // raw model reply ("" if the model returned no text)
  'category',        // classify step only
  'category_method', // exact | llm | llm_unmatched | no_answer | error
  'stop_reason',     // e.g. end_turn, max_tokens (cut off), refusal
  'attempts',        // API calls for this step, retries included (0 = no call needed)
  'latency_ms',      // duration of the final attempt
  'input_tokens',
  'output_tokens',
  'timestamp',       // ISO 8601, UTC, when the step finished
  'error',           // empty on success
];

/** Columns of a run summary (CSV export). Most important first. */
export const RUN_COLUMNS = [
  'run_id',
  'answer',          // "n/a" in the CSV if the model gave no answer
  'category',        // only if categories were defined
  'category_method',
  'stop_reason',
  'error',
  'model',
  'effort',
  'temperature',
  'prompt',
  'system',
  'attempts',
  'latency_ms',
  'input_tokens',    // all steps of the run together
  'output_tokens',
  'timestamp',
  'batch_id',
];

/** Creates a row with every column present (missing values become null). */
export function makeRow(fields) {
  const row = {};
  for (const col of COLUMNS) row[col] = fields[col] ?? null;
  return row;
}

/** Rows arrive in completion order; everything shown or exported is sorted by run and step. */
export function sortRows(rows) {
  return [...rows].sort((a, b) => a.run_id - b.run_id || a.step_id - b.step_id);
}

function sum(values) {
  const numbers = values.filter((v) => typeof v === 'number');
  return numbers.length ? numbers.reduce((a, b) => a + b, 0) : null;
}

/**
 * One summary per run, sorted by run_id. Every run that produced at least one row
 * appears. With categories, every run gets a category: "n/a" if there was no
 * answer, an error, or the batch stopped before the answer was sorted.
 */
export function summarizeRuns(rows, { categories = [] } = {}) {
  const byRun = new Map();
  for (const row of rows) {
    if (!byRun.has(row.run_id)) byRun.set(row.run_id, []);
    byRun.get(row.run_id).push(row);
  }
  const hasCategories = categories.length > 0;

  return [...byRun.keys()].sort((a, b) => a - b).map((runId) => {
    const steps = byRun.get(runId);
    const gen = steps.find((r) => r.step_type === 'generate');
    const cls = steps.find((r) => r.step_type === 'classify');
    let category = null;
    let method = null;
    if (hasCategories) {
      if (cls) { category = cls.category ?? NA; method = cls.category_method; }
      else { category = NA; method = gen?.error ? 'error' : 'not_sorted'; }
    }
    return {
      run_id: runId,
      answer: gen?.output ?? null,
      category,
      category_method: method,
      stop_reason: gen?.stop_reason ?? null,
      error: gen?.error || cls?.error || null,
      model: gen?.model ?? null,
      effort: gen?.effort ?? null,
      temperature: gen?.temperature ?? null,
      prompt: gen?.input ?? null,
      system: gen?.system ?? null,
      attempts: gen?.attempts ?? null,
      latency_ms: gen?.latency_ms ?? null,
      input_tokens: sum(steps.map((r) => r.input_tokens)),
      output_tokens: sum(steps.map((r) => r.output_tokens)),
      timestamp: gen?.timestamp ?? null,
      batch_id: gen?.batch_id ?? null,
    };
  });
}

/** True if a model answer is missing or only whitespace. */
export function isEmptyAnswer(text) {
  return text === null || text === undefined || String(text).trim() === '';
}

// Spreadsheet apps execute cells that start with these characters as formulas.
// An LLM answer like "=HYPERLINK(...)" must stay text, so we prefix a single quote.
// Only applied to CSV text fields; the JSON export always keeps the raw text.
const FORMULA_START = /^[=+\-@\t\r]/;

function csvCell(value, delimiter) {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (typeof value === 'string' && FORMULA_START.test(text)) text = `'${text}`;
  const needsQuotes = text.includes(delimiter) || text.includes('"') || text.includes('\n') || text.includes('\r');
  return needsQuotes ? `"${text.replaceAll('"', '""')}"` : text;
}

/**
 * RFC 4180 CSV. UTF-8 with BOM so Excel shows special characters correctly.
 * columns:   which fields, in which order
 * delimiter: "," (default, for R / Python / most tools) or ";" (German Excel)
 * naColumns: columns where a missing or empty value is written as "n/a"
 */
export function toCSV(records, { columns, delimiter = ',', naColumns = [] }) {
  const lines = [columns.join(delimiter)];
  for (const record of records) {
    lines.push(columns.map((col) => {
      const value = naColumns.includes(col) && isEmptyAnswer(record[col]) ? NA : record[col];
      return csvCell(value, delimiter);
    }).join(delimiter));
  }
  return '﻿' + lines.join('\r\n') + '\r\n';
}

/** JSON export: settings of the batch (`meta`) plus all step rows. Never contains the API key. */
export function toJSON(meta, rows) {
  return JSON.stringify({ meta, rows: sortRows(rows) }, null, 2);
}

/** Offers a text file for download without any server. */
export function download(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
