# LLM Batch Playground

Send one prompt to an LLM many times, each call fully isolated (no chat history, no memory). Optionally sort the answers into categories you define, see the distribution as a chart, and export everything as CSV or JSON.

Example: *"You enter a corridor. Answer only with left or right."* — 100 times, categories `left` and `right`, then look at the distribution.

- Runs entirely in your browser. No backend, no database, no cookies, no tracking.
- Your browser talks to the LLM API directly. Your API key never leaves your browser except in the request to the provider.
- Plain HTML, CSS and JavaScript modules. No build step, no frameworks, no external scripts. You can read the whole code in a few minutes.

Provider today: **Anthropic (Claude)**. More providers can be added as adapters (see [Architecture](#architecture)).

## Usage

1. Open the app (GitHub Pages link, or run it locally, see below).
2. Choose provider and model, paste your API key.
3. Enter the prompt (optionally a system prompt) and, optionally, answer categories.
4. Set the number of runs (1–1000) with the field or the slider.
5. Press **Start**. Keep the tab open until the batch ends. Switching to other tabs is fine.
6. Watch the **distribution** fill up, copy it into Excel, or export the results as **CSV** or **JSON**. This also works after you stopped a batch or it stopped itself: everything finished up to that point is kept.

### Hosting and tests

The app is meant to run on GitHub Pages (Settings → Pages → deploy from `main`, folder `/`). Browsers do not load JavaScript modules from `file://`, so opening `index.html` directly from disk does not work.

Tests need no API key and make no network calls. Open `…/tests/` on your GitHub Pages site, or run `node tests/tests.js`.

## Answer categories

Write one category per line, e.g. `left` and `right`. Each run then gets exactly one category. **`n/a` is always added**, even if you do not write it: it collects answers that fit no category, missing answers and failed runs.

How an answer is sorted (column `category_method`):

| Method | When | API call |
|---|---|---|
| `exact` | The answer is a category, ignoring case, spaces, punctuation and markdown (`"**Left.**"` → `left`). | No |
| `llm` | Otherwise the same model sorts it, with effort `low` and temperature `0` where the model accepts it, as predictable as the model allows. | Yes |
| `llm_unmatched` | The model replied with something that is not a category → `n/a`. Its reply stays visible in the JSON. | Yes |
| `no_answer` | The model returned no text → `n/a`. | No |
| `error` | The run failed → `n/a`. | – |
| `not_sorted` | The batch stopped before the answer was sorted → `n/a`. | – |

Sorting calls count toward the call limit. With categories, a run needs one or two calls.

Sorting with the same model that answered is a simplification: the model judges its own answers. For short, clear categories this matters little. If you want to check, compare a sample of `answer` and `category` in the CSV.

## Distribution

The chart counts the runs per category (or, without categories, per identical answer, ignoring case and punctuation; the 10 most frequent are shown, the rest as "Other").

Each bar shows the share of runs. The thin line is the **95 % range** (Wilson confidence interval): if you repeated the batch with the same settings, the share would very likely land in it. With 20 runs the range is wide, with 500 it is narrow. If the ranges of two categories overlap a lot, the difference between them may be chance.

**Copy table for Excel** puts category, count, share and range on the clipboard, ready to paste into a spreadsheet.

## Settings

| Setting | Meaning |
|---|---|
| Runs | How many isolated calls to make. 1 to 1000. |
| Effort | How much the model thinks before answering (`low`, `medium`, `high`), also called adaptive thinking. It replaces the older "extended thinking" settings. Current Claude models only offer this knob. Default `low`: short answers rarely need more, and it is faster and cheaper. It can change the answers, so keep it the same when you compare batches. |
| Temperature | Only shown for models that accept it (older Claude models). Current Claude models reject it and always sample at their default. |
| Parallel requests | Requests at the same time, 1 to 10 (default 2). Higher is faster, but hits rate limits sooner. |
| Max tokens per answer | Upper limit per answer (default 2000). Thinking counts against it, so do not set it too low. Answers that hit the limit get `stop_reason = max_tokens`. |

## Limits and safety stops

These limits are fixed in the code ([`js/runner.js`](js/runner.js)) and checked twice: by the form and by the runner.

| Limit | Value | Why |
|---|---|---|
| Runs per batch | 1000 | Protects against typos like 10000. |
| Parallel requests | 10 | Protects against flooding the API and your rate limit. |
| API calls per batch | 1000, **retries and sorting calls included** | The real cost limit. If it is reached, the batch stops and keeps all results so far. With 1000 runs, every retry means one run less; with categories, at least about 500 runs fit. |
| Failures in a row | 10 | Stops a batch that cannot succeed (for example: no credit left). |
| Attempts per step | 5 | One try plus up to 4 retries. |

Retries happen for rate limits (429), overload (529), server errors (5xx) and network errors. The app waits as long as the server asks (`retry-after`), otherwise 1 s, 2 s, 4 s … up to 30 s, with a little randomness. Errors that would fail for every run (wrong key, unknown model, invalid request) stop the batch immediately.

**Important:** These limits protect against mistakes, not against intent. Anyone can change the code in their own browser. The only real protection for your money is a spending limit at the provider (see below).

## Results format

The table on the page shows one line per run, sorted by run number. Runs that answer faster appear first and the others fill the gaps as they finish.

### CSV: one row per run, for spreadsheets

| Column | Meaning |
|---|---|
| `run_id` | Run number, 1 to n. |
| `answer` | The model's answer. **`n/a`** if it returned no text (see `stop_reason`). |
| `category`, `category_method` | Only with categories. See [Answer categories](#answer-categories). |
| `stop_reason` | `end_turn` (normal), `max_tokens` (cut off), `refusal` (model declined). Empty answers usually come from one of the last two. |
| `error` | Empty on success. |
| `model`, `effort`, `temperature` | Parameters actually sent. Empty means: not sent. |
| `prompt`, `system` | What was sent. |
| `attempts`, `latency_ms` | API calls for the answer (retries included) and the duration of the final attempt. |
| `input_tokens`, `output_tokens` | Tokens of all steps of the run, for cost checks. |
| `timestamp` | When the answer arrived, ISO 8601, UTC. |
| `batch_id` | Unique ID of the batch. Lets you merge several exports. |

RFC 4180, UTF-8 with BOM (so Excel shows special characters correctly). Separator: comma, or semicolon for Excel with German settings. Text cells starting with `=`, `+`, `-` or `@` get a leading `'`, so spreadsheet apps do not run an LLM answer as a formula.

### JSON: every step in full detail

`meta` (app version, all settings including categories, start and end time, stop reason, totals, limits) and `rows`: one row per step (`generate`, and `classify` if categories are set) with `step_id`, `step_type`, `input` and the raw `output` of each call, plus the columns above. Values are raw: a missing answer is `""`, not `n/a`. It never contains your API key.

Unfinished runs are not exported: if you stop a batch, requests in flight are cancelled and do not appear.

## Security

- **Create a dedicated API key** for this app, with a **spending limit** and, if your provider supports it, an expiry date. Delete it when you no longer need it. Anthropic: set the limit for the workspace of the key in the [Console](https://console.anthropic.com/settings/limits).
- **The key is not stored.** It lives only in the input field and in memory during a batch. No `localStorage`, no cookies. With *"Clear the key when the batch ends"* (on by default) the field is emptied afterwards.
- **The key is sent only to the provider.** The page's Content-Security-Policy (in [`index.html`](index.html)) allows network requests only to the LLM APIs. Even injected code could not send the key anywhere else.
- **Remaining risk: browser extensions.** Extensions with access to all pages can read input fields. Use a browser profile without extensions, or a private window with extensions disabled.
- **Why the header `anthropic-dangerous-direct-browser-access`?** Anthropic blocks browser calls unless this header is set. The goal is to stop developers from putting *their own* key into a public website where every visitor could see it. Here, every user brings their own key, which is the intended use of this header.
- **Model output is shown as plain text**, never as HTML.

**Data use by the provider:** your prompts and answers go to the provider and fall under its terms. For the Anthropic API, the [Commercial Terms](https://www.anthropic.com/legal/commercial-terms) say that customer content is not used for training, and API data is usually kept for a limited time (currently 30 days by default). Check the current terms before sending sensitive data.

## Interpreting the results

The spread across runs shows **the model's assumptions and its uncertainty** for this exact prompt and these settings. It is **not** a probability of anything in the real world. If 70 of 100 runs say "left", that says something about the model, not about people in corridors.

Also keep in mind:

- Small changes to the prompt, system prompt or model version can change the distribution a lot.
- Effort and temperature change the spread. Always report them (they are in every row).
- For current Claude models the spread comes from their default sampling. You cannot turn it up or down with temperature.

## Architecture

```
index.html              the page, with the Content-Security-Policy
css/style.css
js/main.js              connects the page to the logic
js/runner.js            worker pool, limits, retries, abort
js/steps.js             what one run does (a list of steps)
js/results.js           result rows, run summaries, CSV and JSON export
js/stats.js             distribution and 95 % ranges
js/providers/index.js   list of providers
js/providers/anthropic.js
tests/                  tests in the browser or with Node, no framework
```

- **A run is a list of steps:** `generate`, plus `classify` if categories are set. Steps can also finish without an API call (exact matches). Later: chains of steps with state.
- **Providers are adapters** with one function that sends text and returns text, plus a list of models and what parameters they accept. To add a provider, add a file in `js/providers/` and register it in `index.js`. Add its API host to `connect-src` in the Content-Security-Policy.

### Releasing a new version

Browsers keep files from GitHub Pages for up to 10 minutes. So that they never mix old and new files, every reference to a script or stylesheet carries the version, e.g. `js/main.js?v=0.2.1`.

For a new version:

1. Replace the old version everywhere (search for `?v=0.2.1`) and set `APP_VERSION` in `js/main.js` to the same value.
2. Run `node tests/tests.js`. The test "Release: every file reference carries the same version" fails if a reference was missed.
3. Optional: create a GitHub release with the same number, so exports (`meta.app_version`) can be traced to the exact code.

If something goes wrong anyway, the page shows a message instead of freezing: "Something went wrong … Reload the page with Ctrl+F5".

## License

[MIT](LICENSE)
