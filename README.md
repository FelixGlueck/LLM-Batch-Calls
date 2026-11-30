# LLM Batch Playground

Send one prompt to an LLM many times, each call fully isolated (no chat history, no memory), and export the answers as CSV or JSON. You do the statistics yourself.

Example: *"You enter a corridor. Answer only with left or right."* — 100 times, then count.

- Runs entirely in your browser. No backend, no database, no cookies, no tracking.
- Your browser talks to the LLM API directly. Your API key never leaves your browser except in the request to the provider.
- Plain HTML, CSS and JavaScript modules. No build step, no frameworks, no external scripts. You can read the whole code in a few minutes.

Provider today: **Anthropic (Claude)**. More providers can be added as adapters (see [Architecture](#architecture)).

## Usage

1. Open the app (GitHub Pages link, or run it locally, see below).
2. Choose provider and model, paste your API key.
3. Enter the prompt (optionally a system prompt).
4. Set the number of runs (1–1000) with the field or the slider.
5. Press **Start**. Keep the tab open until the batch ends. Switching to other tabs is fine.
6. Export the results as **CSV** or **JSON**. This also works after you stopped a batch or it stopped itself: everything finished up to that point is kept.

### Run locally

Browsers do not load JavaScript modules from `file://`, so serve the folder with any static web server, for example:

```sh
python -m http.server 8000
```

Then open <http://localhost:8000>. Tests: <http://localhost:8000/tests/>.

## Settings

| Setting | Meaning |
|---|---|
| Runs | How many isolated calls to make. 1 to 1000. |
| Effort | How much the model thinks before answering (`low`, `medium`, `high`). Current Claude models only offer this knob. Default `low`: short answers rarely need more, and it is faster and cheaper. |
| Temperature | Only shown for models that accept it (older Claude models). Current Claude models reject it and always sample at their default. |
| Parallel requests | Requests at the same time, 1 to 10 (default 2). Higher is faster, but hits rate limits sooner. |
| Max tokens per answer | Upper limit per answer (default 2000). Thinking counts against it, so do not set it too low. Answers that hit the limit get `stop_reason = max_tokens`. |

## Limits and safety stops

These limits are fixed in the code ([`js/runner.js`](js/runner.js)) and checked twice: by the form and by the runner.

| Limit | Value | Why |
|---|---|---|
| Runs per batch | 1000 | Protects against typos like 10000. |
| Parallel requests | 10 | Protects against flooding the API and your rate limit. |
| API calls per batch | 1000, **retries included** | The real cost limit. If it is reached, the batch stops and keeps all results so far. With 1000 runs, every retry means one run less. |
| Failures in a row | 10 | Stops a batch that cannot succeed (for example: no credit left). |
| Attempts per step | 5 | One try plus up to 4 retries. |

Retries happen for rate limits (429), overload (529), server errors (5xx) and network errors. The app waits as long as the server asks (`retry-after`), otherwise 1 s, 2 s, 4 s … up to 30 s, with a little randomness. Errors that would fail for every run (wrong key, unknown model, invalid request) stop the batch immediately.

**Important:** These limits protect against mistakes, not against intent. Anyone can change the code in their own browser. The only real protection for your money is a spending limit at the provider (see below).

## Results format

One row per step. Stage 1 has one step per run, so one row per run.

| Column | Meaning |
|---|---|
| `batch_id` | Unique ID of the batch. Lets you merge several exports. |
| `run_id` | Run number, 1 to n. |
| `step_id`, `step_type` | Step within the run. Stage 1: always `1`, `generate`. |
| `provider`, `model` | |
| `temperature`, `effort`, `max_tokens` | Parameters actually sent. Empty (`null`) means: not sent. |
| `system`, `input`, `output` | System prompt, prompt and answer. |
| `stop_reason` | `end_turn` (normal), `max_tokens` (cut off), `refusal` (model declined). Count refusals separately, not as "unclear". |
| `attempts` | API calls for this step, retries included. |
| `latency_ms` | Duration of the final attempt. |
| `input_tokens`, `output_tokens` | Token usage, for cost checks. |
| `timestamp` | When the step finished, ISO 8601, UTC. |
| `error` | Empty on success. |

**JSON** contains `meta` (app version, all settings of the batch, start and end time, stop reason, totals, limits) and `rows`. It never contains your API key.

**CSV** follows RFC 4180, UTF-8 with BOM (so Excel shows special characters correctly). Separator: comma, or semicolon for Excel with German settings. Text cells starting with `=`, `+`, `-` or `@` get a leading `'`, so spreadsheet apps do not run an LLM answer as a formula. The JSON export always contains the unchanged text.

Unfinished runs are not exported: if you stop a batch, requests in flight are cancelled and do not appear as rows.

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
js/results.js           result rows, CSV and JSON export
js/providers/index.js   list of providers
js/providers/anthropic.js
tests/                  tests in the browser, no framework
```

- **A run is a list of steps.** Today it is one step (`generate`). Planned: a second step that sorts each answer into categories you define, with a simple count. Later: chains of steps with state.
- **Providers are adapters** with one function that sends text and returns text, plus a list of models and what parameters they accept. To add a provider, add a file in `js/providers/` and register it in `index.js`. Add its API host to `connect-src` in the Content-Security-Policy.

## License

[MIT](LICENSE)
