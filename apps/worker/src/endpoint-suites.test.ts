import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type Docker from "dockerode";
import { QaBuddyDatabase } from "@qa-buddy/db";
import type { RepositoryInput } from "@qa-buddy/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EndpointSuiteProcess,
  endpointRunnerEnvironment,
  mentionsLiquibasePullFailure,
  readEndpointReports
} from "./endpoint-suites.js";
import { RunLogger } from "./logger.js";
import { TEST_RESULTS_FILE_NAME } from "./test-results.js";
import { QaBuddyWorker } from "./worker.js";

/**
 * Stands in for the repository's test runner: prints its Compose project,
 * writes a Jest report into that project's artifacts, and exits with the code
 * the spec asks for. The spec can also make it wait for a stop, and it records
 * the environment it was given.
 */
const fakeRunner = `
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const spec = JSON.parse(readFileSync(process.argv[3], "utf8"));
const project = "idp-" + spec.runId + "-0a1b2c3d";
console.log("Compose project: " + project);
writeFileSync("runner-env.json", JSON.stringify(process.env));
console.log("Runner environment: TEST_ENV_SOURCE=" + process.env.TEST_ENV_SOURCE + " GITHUB_TOKEN=" + (process.env.GITHUB_TOKEN ?? "unset"));
const results = "test/runner/artifacts/" + project + "/" + spec.runId + "/test-results";
mkdirSync(results, { recursive: true });
writeFileSync(results + "/endpoints.json", JSON.stringify({
  testResults: [{
    name: "/work/apps/api/test/endpoints/users.e2e-spec.ts",
    status: spec.failed ? "failed" : "passed",
    assertionResults: [
      { ancestorTitles: ["users"], title: "lists users", status: "passed" },
      { ancestorTitles: ["users"], title: "rejects strangers", status: spec.failed ? "failed" : "passed", failureMessages: spec.failed ? ["expected 403"] : [] }
    ]
  }]
}));
if (spec.wait) {
  process.on("SIGTERM", () => { writeFileSync("stopped-cleanly", "yes"); process.exit(130); });
  setInterval(() => {}, 1000);
} else {
  process.exit(spec.failed ? 1 : 0);
}
`;

let directory = "";
let logger: RunLogger;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "qa-buddy-endpoints-"));
  logger = new RunLogger(directory, "run-1", []);
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

function writeRepository(root: string, specs: Record<string, object>): void {
  mkdirSync(path.join(root, "test/runner/examples"), { recursive: true });
  writeFileSync(path.join(root, "test/runner/run.mjs"), fakeRunner, "utf8");
  for (const [name, spec] of Object.entries(specs)) {
    writeFileSync(path.join(root, "test/runner/examples", name), JSON.stringify(spec), "utf8");
  }
}

describe("endpoint runner environment", () => {
  it("passes only the runner settings and basics, never the worker's GitHub token", () => {
    const environment = endpointRunnerEnvironment("arm64", {
      PATH: "/usr/bin",
      HOME: "/root",
      GITHUB_TOKEN: "ghp_secret",
      GITHUB_IDP_REGISTRY: "registry-secret",
      DOCKER_HOST: "unix:///var/run/docker.sock"
    });

    expect(environment).toEqual({
      PATH: "/usr/bin",
      HOME: "/root",
      TEST_ENV_SOURCE: "example",
      LIQUIBASE_PULL: "missing",
      TEST_PLATFORM: "linux/arm64",
      DOCKER_HOST: "unix:///var/run/docker.sock"
    });
    expect(endpointRunnerEnvironment("x64", {}).TEST_PLATFORM).toBe("linux/amd64");
  });

  it("recognizes a Liquibase image that could not be pulled from ECR", () => {
    expect(
      mentionsLiquibasePullFailure(
        "liquibase Pulling\nError response from daemon: Head \"https://381492151673.dkr.ecr.us-east-1.amazonaws.com/v2/idplans/liquibase/manifests/latest\": no basic auth credentials"
      )
    ).toBe(true);
    expect(mentionsLiquibasePullFailure("liquibase exited with code 0")).toBe(false);
  });
});

describe("endpoint suite reports", () => {
  it("merges every Jest report in the project's artifacts, relative to the runner's /work root", () => {
    const suites: Array<[string, string]> = [
      ["rpm-api-endpoints", "lists assets"],
      ["idp-api-endpoints", "creates a tenant"]
    ];
    for (const [suite, title] of suites) {
      const results = path.join(directory, "test/runner/artifacts/idp-both-1234", suite, "test-results");
      mkdirSync(results, { recursive: true });
      writeFileSync(
        path.join(results, "endpoints.json"),
        JSON.stringify({
          testResults: [{ name: `/work/apps/${suite}/test/a.e2e-spec.ts`, assertionResults: [{ title, status: "passed" }] }]
        })
      );
    }
    // Other evidence beside the report is ignored rather than failing the suite.
    writeFileSync(
      path.join(directory, "test/runner/artifacts/idp-both-1234/idp-api-endpoints/test-results/other.json"),
      JSON.stringify({ suites: [] })
    );

    const results = readEndpointReports(directory, "idp-both-1234");

    expect(results).toMatchObject({ total: 2, passed: 2, failed: 0 });
    expect(results?.testCases.map((test) => test.filePath)).toEqual([
      "apps/idp-api-endpoints/test/a.e2e-spec.ts",
      "apps/rpm-api-endpoints/test/a.e2e-spec.ts"
    ]);
  });

  it("returns null when the runner left no report, and refuses an unexpected project name", () => {
    mkdirSync(path.join(directory, "test/runner/artifacts/idp-empty-1234"), { recursive: true });
    expect(readEndpointReports(directory, "idp-empty-1234")).toBeNull();
    expect(readEndpointReports(directory, "../../etc")).toBeNull();
  });
});

describe("running an endpoint suite", () => {
  it("reports the runner's Compose project and exit code", async () => {
    writeRepository(directory, { "failing.json": { runId: "failing", failed: true } });

    const outcome = await new EndpointSuiteProcess().run({
      repositoryDirectory: directory,
      spec: "test/runner/examples/failing.json",
      logger,
      environment: endpointRunnerEnvironment(),
      timeoutMs: 30_000,
      idleMs: 30_000
    });

    expect(outcome).toEqual({
      exitCode: 1,
      composeProject: "idp-failing-0a1b2c3d",
      failure: null,
      needsLiquibaseImage: false
    });
    expect(readEndpointReports(directory, "idp-failing-0a1b2c3d")).toMatchObject({ passed: 1, failed: 1 });
  });

  it("stops the runner with SIGTERM so it can remove its containers, and waits for it", async () => {
    writeRepository(directory, { "slow.json": { runId: "slow", wait: true } });
    const runner = new EndpointSuiteProcess();
    const running = runner.run({
      repositoryDirectory: directory,
      spec: "test/runner/examples/slow.json",
      logger,
      environment: endpointRunnerEnvironment(),
      timeoutMs: 30_000,
      idleMs: 30_000
    });
    const deadline = Date.now() + 10_000;
    while (!existsSync(path.join(directory, "runner-env.json")) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    await runner.stop();

    expect(existsSync(path.join(directory, "stopped-cleanly"))).toBe(true);
    await expect(running).resolves.toMatchObject({ exitCode: null, failure: "Run stopped by request" });
  });

  it("stops a runner that goes quiet for longer than the idle limit", async () => {
    writeRepository(directory, { "quiet.json": { runId: "quiet", wait: true } });

    const outcome = await new EndpointSuiteProcess().run({
      repositoryDirectory: directory,
      spec: "test/runner/examples/quiet.json",
      logger,
      environment: endpointRunnerEnvironment(),
      timeoutMs: 30_000,
      idleMs: 300
    });

    expect(outcome.exitCode).toBeNull();
    expect(outcome.failure).toMatch(/produced no output/);
    expect(existsSync(path.join(directory, "stopped-cleanly"))).toBe(true);
  });
});

describe("worker runs with endpoint suites", () => {
  let sourceRepository = "";
  let endpointDirectory = "";
  let database: QaBuddyDatabase;
  let worker: QaBuddyWorker | null = null;
  const gitEnvironment = {
    ...process.env,
    GIT_AUTHOR_NAME: "QA Buddy",
    GIT_AUTHOR_EMAIL: "qa@example.com",
    GIT_COMMITTER_NAME: "QA Buddy",
    GIT_COMMITTER_EMAIL: "qa@example.com"
  };

  const repositoryInput = (): RepositoryInput => ({
    name: "Platform",
    githubUrl: `file://${sourceRepository}`,
    defaultRef: "main",
    additionalWorkspaces: [],
    excludedWorkspaces: [],
    endpointSuites: ["test/runner/examples/rpm-api-endpoints.json", "test/runner/examples/idp-api-endpoints.json"],
    runnerImage: "node:22-bookworm",
    testWorkerLimit: 2,
    timeoutMinutes: 30,
    environmentAllowlist: [],
    autoDetect: false,
    apps: [
      {
        name: "Web",
        workingDirectory: ".",
        testCommand: "pnpm test",
        coverageFormat: "istanbul-summary-json",
        coveragePath: "coverage/coverage-summary.json"
      }
    ]
  });

  /** A runner container whose test command leaves a passing report and coverage behind. */
  function fakeDocker(onExec: () => void): Docker {
    const container = {
      start: async () => undefined,
      exec: async () => ({
        start: async () => {
          onExec();
          const stream = new PassThrough();
          stream.resume();
          stream.end();
          return stream;
        },
        inspect: async () => ({ ExitCode: 0 })
      }),
      kill: async () => undefined,
      remove: async () => undefined
    };
    return {
      listContainers: async () => [],
      getImage: () => ({ inspect: async () => ({}) }),
      createContainer: async () => container,
      getContainer: () => container,
      modem: { demuxStream: () => undefined, followProgress: () => undefined }
    } as unknown as Docker;
  }

  function startWorker(onExec: () => void = () => undefined): void {
    worker = new QaBuddyWorker({
      database,
      docker: fakeDocker(onExec),
      dataDirectory: directory,
      workspaceDirectory: path.join(directory, "workspaces"),
      workspaceVolume: "qa-buddy-workspaces",
      endpointDirectory,
      historyLimit: 20,
      pollIntervalMs: 10
    });
    void worker.run();
  }

  async function waitForFinish(runId: string): Promise<void> {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (database.getRun(runId)?.finishedAt) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("Timed out waiting for the run to finish");
  }

  beforeEach(() => {
    sourceRepository = path.join(directory, "source");
    endpointDirectory = path.join(directory, "endpoint-suites");
    writeRepository(sourceRepository, {
      "rpm-api-endpoints.json": { runId: "rpm-api-endpoints" },
      "idp-api-endpoints.json": { runId: "idp-api-endpoints", failed: true }
    });
    execFileSync("git", ["init", "--quiet", "--initial-branch=main"], { cwd: sourceRepository, env: gitEnvironment });
    execFileSync("git", ["add", "-A"], { cwd: sourceRepository, env: gitEnvironment });
    execFileSync("git", ["commit", "--quiet", "-m", "initial"], { cwd: sourceRepository, env: gitEnvironment });
    database = new QaBuddyDatabase(path.join(directory, "test.sqlite"));
  });

  afterEach(async () => {
    await worker?.stop();
    worker = null;
    database.close();
  });

  it("runs only the endpoint suites, without the unit test runner, and records each suite's tests", async () => {
    const repository = database.createRepository(repositoryInput());
    const run = database.createRun(repository.id, "main", undefined, false, { unitTests: false, endpointSuites: true });
    let unitCommands = 0;
    startWorker(() => {
      unitCommands += 1;
    });

    await waitForFinish(run.id);

    const finished = database.getRun(run.id)!;
    expect(unitCommands).toBe(0);
    expect(finished.status).toBe("failed");
    expect(finished.error).toBe("1 endpoint suite failed");
    expect(finished.resolvedSha).toMatch(/^[0-9a-f]{40}$/);
    expect(finished.appRuns.map((app) => [app.kind, app.name, app.status, app.testResults?.passed, app.testResults?.failed])).toEqual([
      ["endpoint", "rpm-api-endpoints", "passed", 2, 0],
      ["endpoint", "idp-api-endpoints", "failed", 1, 1]
    ]);
    expect(finished.appRuns[1]?.coverageError).toBe("The endpoint suite exited with code 1");
    // The checkout, with the runner's artifacts, is removed once the run ends.
    expect(readdirSync(endpointDirectory)).toEqual([]);
    // Endpoint suites never become apps in coverage history.
    expect(database.listCoverageSnapshots(repository.id)).toEqual([]);
  });

  it("runs the unit tests first, then the endpoint suites on the same commit", async () => {
    const repository = database.createRepository({
      ...repositoryInput(),
      endpointSuites: ["test/runner/examples/rpm-api-endpoints.json"]
    });
    const run = database.createRun(repository.id, "main", undefined, false, { unitTests: true, endpointSuites: true });
    const previousToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "ghp_worker_only";
    startWorker(() => {
      const checkout = path.join(directory, "workspaces", run.id, "repo");
      writeFileSync(
        path.join(checkout, TEST_RESULTS_FILE_NAME),
        JSON.stringify({ testResults: [{ name: "a.test.ts", assertionResults: [{ title: "works", status: "passed" }] }] })
      );
      mkdirSync(path.join(checkout, "coverage"), { recursive: true });
      writeFileSync(
        path.join(checkout, "coverage/coverage-summary.json"),
        JSON.stringify({
          total: Object.fromEntries(
            ["lines", "statements", "functions", "branches"].map((metric) => [metric, { total: 10, covered: 8, pct: 80 }])
          )
        })
      );
    });
    try {
      await waitForFinish(run.id);
    } finally {
      if (previousToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = previousToken;
    }

    const finished = database.getRun(run.id)!;
    expect(finished.status).toBe("passed");
    expect(finished.appRuns.map((app) => [app.kind, app.name, app.status])).toEqual([
      ["unit", "Web", "passed"],
      ["endpoint", "rpm-api-endpoints", "passed"]
    ]);
    expect(readFileSync(path.join(directory, "logs", `${run.id}.log`), "utf8")).toContain(
      "Runner environment: TEST_ENV_SOURCE=example GITHUB_TOKEN=unset"
    );
  });
});
