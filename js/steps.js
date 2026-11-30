// A run is always a list of steps, executed one after another.
//
// Step 1 "generate": send the user's prompt.
// Step 2 "classify" (only if the user defined answer categories): sort the answer
//   into one of the categories. "n/a" always exists as a category.
// Later (stage 3): chains of steps with state; `ctx` will carry that state.
//
// Step shape:
//   id:   position in the run, starting at 1 (becomes `step_id` in the results)
//   type: short name (becomes `step_type`)
//   prepare(ctx) -> either
//       { request: { system, input }, params?: {...overrides} }   one API call
//       { local: { fields } }                                     no API call needed
//   parse?(output, ctx) -> extra row fields after a successful call
//   onError?() -> extra row fields when the call failed for good
//
//   ctx = { runId, config, outputs: [output of step 1, output of step 2, ...] }

export const NA = 'n/a';
export const MAX_CATEGORIES = 20;
export const MAX_CATEGORY_LENGTH = 100;

/**
 * Normalises text for comparison: lower case, trimmed, without surrounding
 * punctuation, quotes or markdown, single spaces. "  **Left.** " -> "left".
 */
export function normalize(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/^[\s"'`*_.,;:!?()[\]{}«»„“”‚‘’-]+|[\s"'`*_.,;:!?()[\]{}«»„“”‚‘’-]+$/g, '')
    .trim();
}

/**
 * Parses the category field: one category per line, empty lines and duplicates
 * removed. "n/a" is always added at the end, even if the user did not write it.
 * Returns [] if the user defined no category (then no classify step runs).
 */
export function parseCategories(text) {
  const seen = new Set([normalize(NA)]);
  const categories = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const name = line.trim();
    const key = normalize(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    categories.push(name);
  }
  return categories.length ? [...categories, NA] : [];
}

/** Returns the category whose normalised name equals the normalised text, or null. */
export function matchCategory(text, categories) {
  const key = normalize(text);
  if (!key) return null;
  return categories.find((c) => normalize(c) === key) ?? null;
}

export function generateStep(id = 1) {
  return {
    id,
    type: 'generate',
    prepare(ctx) {
      return { request: { system: ctx.config.system, input: ctx.config.prompt } };
    },
  };
}

const CLASSIFY_SYSTEM =
  'You sort a given answer into exactly one category from a fixed list. ' +
  'Reply with the category name only, exactly as written in the list, without explanation. ' +
  `If the answer fits none of the categories, reply: ${NA}`;

export function buildClassifyInput(answer, categories) {
  return [
    'Categories:',
    ...categories.map((c) => `- ${c}`),
    '',
    'Answer to sort:',
    '"""',
    answer,
    '"""',
  ].join('\n');
}

export function classifyStep(id = 2) {
  return {
    id,
    type: 'classify',
    prepare(ctx) {
      const answer = ctx.outputs[0];
      const categories = ctx.config.categories;
      // No answer: nothing to sort, no API call.
      if (!answer || !answer.trim()) {
        return { local: { fields: { category: NA, category_method: 'no_answer' } } };
      }
      // The answer IS a category ("Left." -> "left"): sorted without an API call.
      // Deterministic, free, and it does not depend on a second model judgement.
      const exact = matchCategory(answer, categories);
      if (exact) {
        return { local: { fields: { category: exact, category_method: 'exact' } } };
      }
      // Otherwise the same model decides, as predictably as the model allows:
      // low effort, temperature 0 where the model accepts temperature.
      return {
        request: { system: CLASSIFY_SYSTEM, input: buildClassifyInput(answer, categories) },
        params: { effort: 'low', temperature: 0 },
      };
    },
    parse(output, ctx) {
      const category = matchCategory(output, ctx.config.categories);
      // The model replied with something that is not on the list: count it as n/a,
      // keep its reply in `output` so nothing is hidden.
      return category
        ? { category, category_method: 'llm' }
        : { category: NA, category_method: 'llm_unmatched' };
    },
    onError() {
      return { category: NA, category_method: 'error' };
    },
  };
}

/** Returns the list of steps for one run, based on the user's settings. */
export function buildSteps(config) {
  const steps = [generateStep(1)];
  if (config.categories?.length) steps.push(classifyStep(2));
  return steps;
}
