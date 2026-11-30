// Result rows (one per step) and the CSV / JSON exports derived from them.

export const COLUMNS = [
  'batch_id',      // one ID per batch, so exports from several batches can be merged
  'run_id',        // 1..n within the batch
  'step_id',       // 1..m within the run (stage 1: always 1)
  'step_type',     // "generate" (stage 2 adds "classify")
  'provider',
  'model',
  'temperature',   // null if not sent (current Claude models do not accept it)
  'effort',        // null if not sent
  'max_tokens',
  'system',
  'input',
  'output',
  'stop_reason',   // e.g. end_turn, max_tokens (cut off), refusal
  'attempts',      // number of API calls for this step, retries included
  'latency_ms',    // duration of the final attempt
  'input_tokens',
  'output_tokens',
  'timestamp',     // ISO 8601, UTC, when the step finished
  'error',         // empty on success
];

/** Creates a row with every column present (missing values become null). */
export function makeRow(fields) {
  const row = {};
  for (const col of COLUMNS) row[col] = fields[col] ?? null;
  return row;
}

/** Rows arrive in completion order; exports are sorted by run and step. */
export function sortRows(rows) {
  return [...rows].sort((a, b) => a.run_id - b.run_id || a.step_id - b.step_id);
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
 * RFC 4180 CSV. UTF-8 with BOM so Excel shows umlauts and other characters correctly.
 * delimiter: "," (default, for R / Python / most tools) or ";" (German Excel).
 */
export function toCSV(rows, { delimiter = ',' } = {}) {
  const lines = [COLUMNS.join(delimiter)];
  for (const row of sortRows(rows)) {
    lines.push(COLUMNS.map((col) => csvCell(row[col], delimiter)).join(delimiter));
  }
  return '﻿' + lines.join('\r\n') + '\r\n';
}

/** JSON export: settings of the batch (`meta`) plus all rows. Never contains the API key. */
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
