// Simple, deterministic statistics on the run summaries. No model involved.

import { NA, normalize } from './steps.js?v=0.2.1';
import { isEmptyAnswer } from './results.js?v=0.2.1';

/**
 * 95 % confidence interval for a share (Wilson score interval).
 * Plain meaning: if you repeated the batch with the same settings, the share would
 * very likely land in this range. Few runs give a wide range, many runs a narrow one.
 * Wilson is used because it stays sensible for small n and for shares near 0 % or 100 %.
 */
export function wilson(count, n, z = 1.96) {
  if (n === 0) return { low: 0, high: 0 };
  const p = count / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return { low: Math.max(0, center - half), high: Math.min(1, center + half) };
}

function item(label, count, n, extra = {}) {
  return { label, count, share: n ? count / n : 0, ...wilson(count, n), ...extra };
}

/**
 * Distribution of the runs.
 * With categories: one entry per category in the user's order, "n/a" last, zeros included.
 * Without: answers grouped by their normalised text ("Left." = "left"), most frequent
 *   first; after `topN` the rest is merged into "Other"; missing answers count as "n/a".
 */
export function distribution(runs, { categories = [], topN = 10 } = {}) {
  const n = runs.length;

  if (categories.length) {
    const counts = new Map(categories.map((c) => [c, 0]));
    for (const run of runs) counts.set(run.category ?? NA, (counts.get(run.category ?? NA) ?? 0) + 1);
    return {
      n,
      mode: 'categories',
      items: [...counts].map(([label, count]) => item(label, count, n, { isNA: label === NA })),
    };
  }

  const groups = new Map(); // normalised text -> { label, count }
  let naCount = 0;
  for (const run of runs) {
    if (isEmptyAnswer(run.answer) || run.error) { naCount++; continue; }
    const key = normalize(run.answer) || run.answer.trim();
    if (!groups.has(key)) groups.set(key, { label: run.answer.trim(), count: 0 });
    groups.get(key).count++;
  }
  const sorted = [...groups.values()].sort((a, b) => b.count - a.count);
  const items = sorted.slice(0, topN).map((g) => item(g.label, g.count, n));
  const rest = sorted.slice(topN);
  if (rest.length) {
    const restCount = rest.reduce((s, g) => s + g.count, 0);
    items.push(item(`Other (${rest.length} different answers)`, restCount, n, { isOther: true }));
  }
  if (naCount) items.push(item(NA, naCount, n, { isNA: true }));
  return { n, mode: 'answers', distinct: groups.size, items };
}
