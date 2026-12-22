import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { ENDPOINT_RUNNER_SCRIPT, type TestResults } from "@qa-buddy/shared";
import type { RunLogger } from "./logger.js";
import { parseTestResults } from "./test-results.js";

/** Where the runner's image holds the repository, so report paths become repository-relative. */
const RUNNER_REPOSITORY_ROOT = "/work";
const ARTIFACTS_DIRECTORY = "test/runner/artifacts";
const maximumReportBytes = 50 * 1024 * 1024;
/** How long the runner gets to tear its containers down after a stop or timeout. */
const STOP_GRACE_MS = 120_000;
const OUTPUT_TAIL_CHARACTERS = 64 * 1024;

/**
 * The runner's environment. It gets only these values, never the worker's own
 * environment, so the GitHub token stays in the worker.
 */
export function endpointRunnerEnvironment(
  arch: string = process.arch,
  source: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    PATH: source.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    HOME: source.HOME ?? "/root",
    // The checked-in disposable app settings, never a developer's .env.local files.
    TEST_ENV_SOURCE: "example",
    // Use the Liquibase image already on this machine: QA Buddy has no AWS
    // credentials, so it cannot check ECR for a newer one.
    LIQUIBASE_PULL: "missing",
    // Build and run natively; x86 emulation on Apple Silicon is far slower.
    TEST_PLATFORM: arch === "arm64" ? "linux/arm64" : "linux/amd64"
  };
  if (source.DOCKER_HOST) environment.DOCKER_HOST = source.DOCKER_HOST;
  return environment;
}

export interface EndpointSuiteOutcome {
  /** Null when the runner was stopped, timed out, or could not start. */
  exitCode: number | null;
  /** The runner's Compose project, which names its artifact folder. */
  composeProject: string | null;
  /** Why the runner did not finish on its own, if it did not. */
  failure: string | null;
  /** Whether the output suggests the Liquibase image is missing and needs an ECR login. */
  needsLiquibaseImage: boolean;
}

/** Output that means Docker could not pull the Liquibase image from ECR. */
export function mentionsLiquibasePullFailure(output: string): boolean {
  return (
    /liquibase/i.test(output) &&
    /(no basic auth credentials|pull access denied|authorization token has expired|unauthorized|denied: )/i.test(output)
  );
}

/**
 * Runs one suite spec through the repository's container test runner. The
 * runner starts MySQL, migrates and seeds it, runs the suite, and removes its
 * containers, including after SIGTERM.
 */
export class EndpointSuiteProcess {
  private child: ChildProcess | null = null;
  private closed: Promise<void> = Promise.resolve();
  private stopReason: string | null = null;

  constructor(private readonly options: { stopGraceMs?: number } = {}) {}

  async run(options: {
    repositoryDirectory: string;
    spec: string;
    logger: RunLogger;
    environment: NodeJS.ProcessEnv;
    timeoutMs: number;
    idleMs: number;
  }): Promise<EndpointSuiteOutcome> {
    const args = [ENDPOINT_RUNNER_SCRIPT, "run", options.spec];
    options.logger.line(`$ node ${args.join(" ")}`);
    this.stopReason = null;

    return await new Promise<EndpointSuiteOutcome>((resolve) => {
      const child = spawn(process.execPath, args, {
        cwd: options.repositoryDirectory,
        env: options.environment,
        stdio: ["ignore", "pipe", "pipe"]
      });
      this.child = child;
      this.closed = new Promise((resolveClosed) => {
        child.once("close", () => resolveClosed());
        child.once("error", () => resolveClosed());
      });
      let composeProject: string | null = null;
      let tail = "";
      let idleTimer: NodeJS.Timeout | undefined;
      const resetIdle = (): void => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(
          () => this.terminate(`The endpoint suite produced no output for ${Math.round(options.idleMs / 60_000)} minutes`),
          options.idleMs
        );
      };
      const totalTimer = setTimeout(
        () => this.terminate("The endpoint suite exceeded the run's remaining time"),
        Math.max(1, options.timeoutMs)
      );
      const onOutput = (chunk: Buffer): void => {
        const text = chunk.toString("utf8");
        options.logger.write(text);
        tail = (tail + text).slice(-OUTPUT_TAIL_CHARACTERS);
        composeProject ??= /^Compose project: ([\w.-]+)\s*$/m.exec(tail)?.[1] ?? null;
        resetIdle();
      };
      resetIdle();
      child.stdout?.on("data", onOutput);
      child.stderr?.on("data", onOutput);

      let settled = false;
      const finish = (exitCode: number | null, failure: string | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(totalTimer);
        if (idleTimer) clearTimeout(idleTimer);
        this.child = null;
        resolve({ exitCode, composeProject, failure, needsLiquibaseImage: mentionsLiquibasePullFailure(tail) });
      };
      child.on("error", (error) => finish(null, error.message));
      child.on("close", (code) => finish(this.stopReason ? null : code, this.stopReason));
    });
  }

  /** Asks the runner to stop and waits until it has removed its containers and exited. */
  async stop(reason = "Run stopped by request"): Promise<void> {
    this.terminate(reason);
    await this.closed;
  }

  private terminate(reason: string): void {
    const child = this.child;
    if (!child || this.stopReason) return;
    this.stopReason = reason;
    child.kill("SIGTERM");
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, this.options.stopGraceMs ?? STOP_GRACE_MS).unref();
  }
}

function mergeTestResults(results: TestResults[]): TestResults {
  return {
    total: results.reduce((sum, result) => sum + result.total, 0),
    passed: results.reduce((sum, result) => sum + result.passed, 0),
    failed: results.reduce((sum, result) => sum + result.failed, 0),
    skipped: results.reduce((sum, result) => sum + result.skipped, 0),
    todo: results.reduce((sum, result) => sum + result.todo, 0),
    testCases: results.flatMap((result) => result.testCases)
  };
}

/**
 * Reads the Jest JSON reports the runner left under
 * `test/runner/artifacts/<project>/<suite>/test-results/`, merging them when a
 * spec ran more than one suite. Returns null when there are none.
 */
export function readEndpointReports(repositoryDirectory: string, composeProject: string): TestResults | null {
  if (!/^[\w.-]+$/.test(composeProject)) return null;
  const projectDirectory = path.join(repositoryDirectory, ARTIFACTS_DIRECTORY, composeProject);
  if (!existsSync(projectDirectory)) return null;
  const reportPaths = readdirSync(projectDirectory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(projectDirectory, entry.name, "test-results"))
    .filter((directory) => existsSync(directory))
    .flatMap((directory) =>
      readdirSync(directory)
        .filter((file) => file.endsWith(".json"))
        .map((file) => path.join(directory, file))
    )
    .sort();

  const results: TestResults[] = [];
  let firstError: Error | null = null;
  for (const reportPath of reportPaths) {
    if (statSync(reportPath).size > maximumReportBytes) {
      throw new Error("Endpoint suite report exceeded the 50 MB safety limit");
    }
    try {
      results.push(parseTestResults(readFileSync(reportPath, "utf8"), RUNNER_REPOSITORY_ROOT));
    } catch (error) {
      // Other evidence can sit beside the Jest report; only fail if nothing parsed.
      firstError ??= error instanceof Error ? error : new Error("Unable to parse an endpoint suite report");
    }
  }
  if (results.length === 0) {
    if (firstError) throw firstError;
    return null;
  }
  return mergeTestResults(results);
}

/** The last lines of the runner's service logs, written when the stack failed to start. */
export function serviceLogTail(repositoryDirectory: string, composeProject: string, lines = 80): string | null {
  if (!/^[\w.-]+$/.test(composeProject)) return null;
  const logPath = path.join(repositoryDirectory, ARTIFACTS_DIRECTORY, composeProject, "service-logs.txt");
  if (!existsSync(logPath)) return null;
  const content = readFileSync(logPath, "utf8").trimEnd();
  return content ? content.split("\n").slice(-lines).join("\n") : null;
}
