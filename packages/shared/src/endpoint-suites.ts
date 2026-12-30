/** The repository's container test runner, which endpoint suite specs are passed to. */
export const ENDPOINT_RUNNER_SCRIPT = "test/runner/run.mjs";

/** The name an endpoint suite's results appear under: its spec's file name without `.json`. */
export function endpointSuiteName(spec: string): string {
  return (spec.split("/").pop() ?? spec).replace(/\.json$/i, "");
}

/** The command the worker runs from the repository root, as shown in the run log. */
export function endpointSuiteCommand(spec: string): string {
  return `node ${ENDPOINT_RUNNER_SCRIPT} run ${spec}`;
}
