// Registry of all providers. To add one, create a file next to anthropic.js that
// exports an object with the same shape, and add it to this list.
//
// Adapter shape:
//   id, label, apiHost, keyHint, keyUrl
//   models: [{ id, label, supports: { temperature, effort }, typicalLatencyMs }]
//   effortLevels: string[]            (only used if a model supports effort)
//   temperatureRange: { min, max, step, default }
//   send({ apiKey, model, system, input, params, signal })
//     -> Promise<{ output, stopReason, usage: { inputTokens, outputTokens } }>
//   classifyError(err) -> { retry, fatal, abort?, waitMs?, message }

import { anthropic } from './anthropic.js?v=0.2.1';

export const providers = [anthropic];

export function getProvider(id) {
  const provider = providers.find((p) => p.id === id);
  if (!provider) throw new Error(`Unknown provider: ${id}`);
  return provider;
}
