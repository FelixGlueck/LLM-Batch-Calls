// A run is always a list of steps, executed one after another.
//
// Stage 1: one step ("generate": send the user's prompt).
// Stage 2 (planned): a second step ("classify") that sorts the first answer into
//   user-defined categories. It reads the previous output from `ctx.outputs`.
// Stage 3 (planned): chains of steps with state; `ctx` will carry that state.
//
// Step shape:
//   id:   position in the run, starting at 1 (becomes `step_id` in the results)
//   type: short name (becomes `step_type` in the results)
//   buildRequest(ctx) -> { system, input }
//     ctx = { runId, config, outputs: [output of step 1, output of step 2, ...] }

export function generateStep(id = 1) {
  return {
    id,
    type: 'generate',
    buildRequest(ctx) {
      return { system: ctx.config.system, input: ctx.config.prompt };
    },
  };
}

/** Returns the list of steps for one run, based on the user's settings. */
export function buildSteps(_config) {
  return [generateStep(1)];
}
