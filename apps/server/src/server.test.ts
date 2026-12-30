import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { QaBuddyDatabase } from "@qa-buddy/db";
import { buildServer } from "./server.js";

const input = {
  name: "Example",
  githubUrl: "https://github.com/example/repository",
  defaultRef: "main",
  runnerImage: "node:22-bookworm",
  setupCommand: "npm ci",
  timeoutMinutes: 30,
  environmentAllowlist: [],
  apps: [
    {
      name: "App",
      workingDirectory: ".",
      testCommand: "npm test -- --coverage",
      coverageFormat: "istanbul-summary-json",
      coveragePath: "coverage/coverage-summary.json"
    }
  ]
};

describe("repository API", () => {
  let directory: string;
  let database: QaBuddyDatabase;
  let app: Awaited<ReturnType<typeof buildServer>>;

  beforeEach(async () => {
    directory = mkdtempSync(path.join(tmpdir(), "qa-buddy-api-"));
    database = new QaBuddyDatabase(path.join(directory, "test.sqlite"));
    app = await buildServer({ database, dataDirectory: directory });
  });

  afterEach(async () => {
    await app.close();
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("validates, creates, lists, updates, and reads repositories", async () => {
    const invalid = await app.inject({ method: "POST", url: "/api/repositories", payload: { ...input, githubUrl: "git@example.com:bad" } });
    expect(invalid.statusCode).toBe(400);

    const created = await app.inject({ method: "POST", url: "/api/repositories", payload: input });
    expect(created.statusCode).toBe(201);
    const repositoryId = created.json().repository.id as string;
    expect(created.json().repository.githubUrl).toBe("https://github.com/example/repository.git");

    const list = await app.inject({ method: "GET", url: "/api/repositories" });
    expect(list.json().repositories).toHaveLength(1);

    const updated = await app.inject({ method: "PATCH", url: `/api/repositories/${repositoryId}`, payload: { ...input, name: "Updated" } });
    expect(updated.json().repository.name).toBe("Updated");
  });

  it("queues a run, rejects duplicates, and protects active repositories from deletion", async () => {
    const created = await app.inject({ method: "POST", url: "/api/repositories", payload: input });
    const repositoryId = created.json().repository.id as string;
    const run = await app.inject({ method: "POST", url: `/api/repositories/${repositoryId}/runs`, payload: { ref: "feature/test" } });
    expect(run.statusCode).toBe(202);
    expect(run.json().run.requestedRef).toBe("feature/test");

    const duplicate = await app.inject({ method: "POST", url: `/api/repositories/${repositoryId}/runs`, payload: {} });
    expect(duplicate.statusCode).toBe(409);

    const deletion = await app.inject({ method: "DELETE", url: `/api/repositories/${repositoryId}` });
    expect(deletion.statusCode).toBe(409);
  });

  it("queues only selected apps and rejects unknown selections", async () => {
    const multiAppInput = {
      ...input,
      apps: [
        input.apps[0],
        {
          ...input.apps[0],
          name: "API",
          workingDirectory: "apps/api",
          coveragePath: "apps/api/coverage/coverage-summary.json"
        }
      ]
    };
    const created = await app.inject({ method: "POST", url: "/api/repositories", payload: multiAppInput });
    const repositoryId = created.json().repository.id as string;

    const unknown = await app.inject({
      method: "POST",
      url: `/api/repositories/${repositoryId}/runs`,
      payload: { apps: ["Missing"] }
    });
    expect(unknown.statusCode).toBe(400);

    const selected = await app.inject({
      method: "POST",
      url: `/api/repositories/${repositoryId}/runs`,
      payload: { apps: ["API"] }
    });
    expect(selected.statusCode).toBe(202);
    expect(selected.json().run.selectedApps).toEqual(["API"]);
    expect(selected.json().run.appRuns.map((appRun: { name: string }) => appRun.name)).toEqual(["API"]);
  });

  it("queues endpoint suites only when the repository has them", async () => {
    const created = await app.inject({ method: "POST", url: "/api/repositories", payload: input });
    const repositoryId = created.json().repository.id as string;

    const missing = await app.inject({
      method: "POST",
      url: `/api/repositories/${repositoryId}/runs`,
      payload: { endpointSuites: true }
    });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error).toMatch(/Add endpoint suites/);

    await app.inject({
      method: "PATCH",
      url: `/api/repositories/${repositoryId}`,
      payload: { ...input, endpointSuites: ["test/runner/examples/rpm-api-endpoints.json"] }
    });
    const queued = await app.inject({
      method: "POST",
      url: `/api/repositories/${repositoryId}/runs`,
      payload: { unitTests: false, endpointSuites: true }
    });
    expect(queued.statusCode).toBe(202);
    expect(queued.json().run).toMatchObject({ includeUnitTests: false, includeEndpointSuites: true });
    expect(queued.json().run.appRuns.map((appRun: { kind: string; name: string }) => [appRun.kind, appRun.name])).toEqual([
      ["endpoint", "rpm-api-endpoints"]
    ]);
  });

  it("returns health and not-found errors", async () => {
    expect((await app.inject({ method: "GET", url: "/api/health" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/runs/missing" })).statusCode).toBe(404);
  });

  it("downloads the complete redacted run log separately from the live view", async () => {
    const created = await app.inject({ method: "POST", url: "/api/repositories", payload: input });
    const repositoryId = created.json().repository.id as string;
    const queued = await app.inject({ method: "POST", url: `/api/repositories/${repositoryId}/runs`, payload: {} });
    const runId = queued.json().run.id as string;
    mkdirSync(path.join(directory, "logs"), { recursive: true });
    writeFileSync(path.join(directory, "logs", `${runId}.log`), "full redacted log\n", "utf8");

    const response = await app.inject({ method: "GET", url: `/api/runs/${runId}/log` });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("full redacted log\n");
    expect(response.headers["content-disposition"]).toContain(`qa-buddy-run-${runId}.log`);
  });

  it("rejects a local working tree run until the repository has a local checkout path", async () => {
    const created = await app.inject({ method: "POST", url: "/api/repositories", payload: input });
    const repositoryId = created.json().repository.id as string;

    const rejected = await app.inject({
      method: "POST",
      url: `/api/repositories/${repositoryId}/runs`,
      payload: { useLocalWorkingTree: true }
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().error).toContain("local checkout path");

    await app.inject({
      method: "PATCH",
      url: `/api/repositories/${repositoryId}`,
      payload: { ...input, localPath: "example" }
    });

    const queued = await app.inject({
      method: "POST",
      url: `/api/repositories/${repositoryId}/runs`,
      payload: { useLocalWorkingTree: true }
    });
    expect(queued.statusCode).toBe(202);
    expect(queued.json().run.useLocalWorkingTree).toBe(true);
  });

  it("serves coverage snapshots and filtered per-file rankings", async () => {
    const created = await app.inject({ method: "POST", url: "/api/repositories", payload: input });
    const repositoryId = created.json().repository.id as string;

    const empty = await app.inject({ method: "GET", url: `/api/repositories/${repositoryId}/coverage` });
    expect(empty.json().snapshots).toEqual([]);

    const metric = (covered: number, total: number) => ({ covered, total, percent: null });
    database.replaceCoverageSnapshot(repositoryId, "App", {
      runId: "run-1",
      resolvedSha: "abc123",
      coverageFormat: "istanbul-summary-json",
      coveragePath: "coverage/coverage-summary.json",
      summary: {
        lines: { covered: 5, total: 10, percent: 50 },
        statements: null,
        functions: null,
        branches: { covered: 1, total: 4, percent: 25 }
      },
      files: [
        { path: "src/covered.ts", lines: metric(10, 10), statements: null, functions: null, branches: metric(4, 4) },
        { path: "src/gap.ts", lines: metric(0, 10), statements: null, functions: null, branches: metric(0, 6) }
      ]
    });

    const snapshots = await app.inject({ method: "GET", url: `/api/repositories/${repositoryId}/coverage` });
    expect(snapshots.json().snapshots).toHaveLength(1);
    expect(snapshots.json().snapshots[0].fileCount).toBe(2);

    const ranked = await app.inject({
      method: "GET",
      url: `/api/repositories/${repositoryId}/coverage/files?metric=branches&maxPercent=50`
    });
    expect(ranked.statusCode).toBe(200);
    expect(ranked.json().files.map((file: { path: string }) => file.path)).toEqual(["src/gap.ts"]);
    expect(ranked.json().total).toBe(1);

    const invalid = await app.inject({
      method: "GET",
      url: `/api/repositories/${repositoryId}/coverage/files?metric=nonsense`
    });
    expect(invalid.statusCode).toBe(400);

    const missing = await app.inject({ method: "GET", url: "/api/repositories/does-not-exist/coverage" });
    expect(missing.statusCode).toBe(404);
  });

  it("serves each app's known-bug tests, by id or repository name", async () => {
    const created = await app.inject({ method: "POST", url: "/api/repositories", payload: input });
    const repository = created.json().repository as { id: string; name: string };
    database.replaceKnownBugSnapshot(repository.id, "Web", {
      runId: "run-1",
      resolvedSha: "abc123",
      tests: [
        {
          filePath: "apps/web/src/a.test.ts",
          line: 3,
          runner: "vitest",
          name: "keeps the filter (IDV-500)",
          ancestorTitles: [],
          ticketKeys: ["IDV-500"],
          comment: null,
          parameterized: false,
          state: "failing-as-expected",
          matchedResults: 1
        }
      ]
    });

    const byName = await app.inject({ method: "GET", url: `/api/repositories/${encodeURIComponent(repository.name)}/known-bugs` });
    expect(byName.statusCode).toBe(200);
    expect(byName.json().snapshots).toMatchObject([{ appName: "Web", resolvedSha: "abc123", tests: [{ ticketKeys: ["IDV-500"] }] }]);

    const missing = await app.inject({ method: "GET", url: "/api/repositories/does-not-exist/known-bugs" });
    expect(missing.statusCode).toBe(404);
  });

  it("serves coverage history recorded from completed runs", async () => {
    const created = await app.inject({ method: "POST", url: "/api/repositories", payload: input });
    const repositoryId = created.json().repository.id as string;
    const run = database.createRun(repositoryId);
    database.claimNextRun();
    database.finishAppRun(run.appRuns[0]!.id, {
      status: "passed",
      exitCode: 0,
      coverage: { lines: { covered: 3, total: 4, percent: 75 }, statements: null, functions: null, branches: null }
    });
    database.updateRun(run.id, { status: "passed", finished: true });

    const history = await app.inject({ method: "GET", url: `/api/repositories/${repositoryId}/coverage/history` });
    expect(history.statusCode).toBe(200);
    expect(history.json().entries).toMatchObject([{ runId: run.id, coverage: { lines: { percent: 75 }, branches: null } }]);

    const missing = await app.inject({ method: "GET", url: "/api/repositories/does-not-exist/coverage/history" });
    expect(missing.statusCode).toBe(404);
  });

  it("reports coverage movement per app and group, and explains drops with notes", async () => {
    const created = await app.inject({ method: "POST", url: "/api/repositories", payload: input });
    const repositoryId = created.json().repository.id as string;
    const runWith = (covered: number, total: number, recordedAt: string) => {
      const run = database.createRun(repositoryId);
      database.claimNextRun();
      database.finishAppRun(run.appRuns[0]!.id, {
        status: "passed",
        exitCode: 0,
        coverage: { lines: { covered, total, percent: (covered / total) * 100 }, statements: null, functions: null, branches: null }
      });
      database.updateRun(run.id, { status: "passed", finished: true });
      database.connection.prepare("UPDATE coverage_history SET recorded_at = ? WHERE run_id = ?").run(recordedAt, run.id);
      return run;
    };
    const before = runWith(80, 100, "2026-11-01T12:00:00.000Z");
    const after = runWith(80, 160, "2026-11-05T12:00:00.000Z");
    await app.inject({ method: "POST", url: `/api/repositories/${repositoryId}/app-groups`, payload: { name: "Web team", appNames: ["app"] } });

    const movement = await app.inject({ method: "GET", url: `/api/repositories/${repositoryId}/coverage/movement?window=all&group=web%20team` });
    expect(movement.statusCode).toBe(200);
    const body = movement.json();
    expect(body).toMatchObject({ ref: "main", metric: "lines", window: "all", to: "2026-11-05T12:00:00.000Z", summary: { slipping: 1, addedUncovered: 60 } });
    expect(body.apps).toMatchObject([{ appName: "App", kind: "slipping", cause: "untested-growth", slipFrom: { runId: before.id }, slipTo: { runId: after.id } }]);
    expect(body.groups).toMatchObject([{ name: "Web team", summary: { slipping: 1 } }, { name: "Not in a group", summary: { apps: 0 } }]);

    const saved = await app.inject({
      method: "POST",
      url: `/api/repositories/${repositoryId}/coverage/notes`,
      payload: { appName: "App", fromRunId: before.id, toRunId: after.id, note: "Generated client added, IDP-7" }
    });
    expect(saved.statusCode).toBe(201);
    const explained = await app.inject({ method: "GET", url: `/api/repositories/${repositoryId}/coverage/movement?window=all` });
    expect(explained.json()).toMatchObject({ summary: { slipping: 0, explained: 1 }, apps: [{ explained: true }] });

    const notes = await app.inject({ method: "GET", url: `/api/repositories/${repositoryId}/coverage/notes` });
    expect(notes.json().notes).toMatchObject([{ appName: "App", note: "Generated client added, IDP-7" }]);
    const noteId = notes.json().notes[0].id as string;
    expect((await app.inject({ method: "DELETE", url: `/api/coverage-notes/${noteId}` })).statusCode).toBe(204);
    expect((await app.inject({ method: "DELETE", url: `/api/coverage-notes/${noteId}` })).statusCode).toBe(404);

    const unknownRun = await app.inject({
      method: "POST",
      url: `/api/repositories/${repositoryId}/coverage/notes`,
      payload: { appName: "App", fromRunId: "nope", toRunId: after.id, note: "x" }
    });
    expect(unknownRun.statusCode).toBe(400);
    const empty = await app.inject({ method: "POST", url: `/api/repositories/${repositoryId}/coverage/notes`, payload: { appName: "App", fromRunId: before.id, toRunId: after.id, note: " " } });
    expect(empty.statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: `/api/repositories/${repositoryId}/coverage/movement?window=1y` })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: `/api/repositories/${repositoryId}/coverage/movement?group=Nobody` })).statusCode).toBe(404);
  });

  it("breaks an app's coverage change down by file between two runs", async () => {
    const created = await app.inject({ method: "POST", url: "/api/repositories", payload: input });
    const repositoryId = created.json().repository.id as string;
    const file = (path: string, covered: number, total: number) => ({ path, lines: { covered, total, percent: null }, statements: null, functions: null, branches: null });
    const capture = (runId: string, files: ReturnType<typeof file>[]) =>
      database.replaceCoverageSnapshot(repositoryId, "App", {
        runId,
        resolvedSha: `sha-${runId}`,
        coverageFormat: "istanbul-summary-json",
        coveragePath: "coverage/coverage-summary.json",
        summary: { lines: null, statements: null, functions: null, branches: null },
        files,
        requestedRef: "main"
      });
    capture("r1", [file("src/a.ts", 8, 10)]);
    capture("r2", [file("src/a.ts", 8, 10), file("src/export.ts", 0, 40)]);

    const response = await app.inject({ method: "GET", url: `/api/repositories/${repositoryId}/coverage/movement/files?app=app&from=r1&to=r2` });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      available: true,
      metric: "lines",
      from: { runId: "r1", resolvedSha: "sha-r1" },
      to: { runId: "r2" },
      deltaUncovered: 40,
      files: [{ path: "src/export.ts", kind: "new", deltaUncovered: 40 }]
    });

    const before = await app.inject({ method: "GET", url: `/api/repositories/${repositoryId}/coverage/movement/files?app=App&from=old&to=r2` });
    expect(before.json()).toMatchObject({ available: false, from: null, files: [] });
    expect((await app.inject({ method: "GET", url: `/api/repositories/${repositoryId}/coverage/movement/files?app=App` })).statusCode).toBe(400);
  });

  it("lists the commits between two runs that touched the app, ranked by the untested code in the files they touched", async () => {
    const created = await app.inject({ method: "POST", url: "/api/repositories", payload: input });
    const repositoryId = created.json().repository.id as string;
    const file = (path: string, covered: number, total: number) => ({ path, lines: { covered, total, percent: null }, statements: null, functions: null, branches: null });
    const measure = (sha: string, at: string, files: ReturnType<typeof file>[]) => {
      const run = database.createRun(repositoryId);
      database.claimNextRun();
      database.updateRun(run.id, { resolvedSha: sha, dirty: false });
      database.finishAppRun(run.appRuns[0]!.id, {
        status: "passed",
        exitCode: 0,
        coverage: { lines: { covered: 1, total: 2, percent: 50 }, statements: null, functions: null, branches: null }
      });
      database.replaceCoverageSnapshot(repositoryId, "App", {
        runId: run.id,
        resolvedSha: sha,
        coverageFormat: "istanbul-summary-json",
        coveragePath: "coverage/coverage-summary.json",
        summary: { lines: null, statements: null, functions: null, branches: null },
        files,
        requestedRef: "main"
      });
      database.updateRun(run.id, { status: "passed", finished: true });
      database.connection.prepare("UPDATE coverage_history SET recorded_at = ? WHERE run_id = ?").run(at, run.id);
      return run.id;
    };
    const from = measure("s1", "2026-12-01T00:00:00.000Z", [file("src/a.ts", 8, 10)]);
    const to = measure("s2", "2026-12-02T00:00:00.000Z", [file("src/a.ts", 8, 10), file("src/export.ts", 0, 40)]);
    const stored = (sha: string, subject: string, files: string[]) => ({
      sha, subject, committedAt: "2026-12-01T12:00:00.000Z", parentCount: 1, pullRequest: 7, ticketKeys: ["IDP-7"], files, filesTruncated: false
    });
    database.saveCommits(repositoryId, [stored("c1", "[IDP-7] Add export (#7)", ["src/export.ts"]), stored("s2", "Docs (#8)", ["README.md"])]);
    database.saveCommitRange(repositoryId, "s1", "s2", ["c1", "s2"], true);

    const response = await app.inject({ method: "GET", url: `/api/repositories/${repositoryId}/coverage/movement/commits?app=App&from=${from}&to=${to}` });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      fromSha: "s1",
      toSha: "s2",
      complete: true,
      fileHistory: true,
      totalCommits: 2,
      commits: [
        { sha: "c1", pullRequest: 7, ticketKeys: ["IDP-7"], uncoveredInTouchedFiles: 40, filesGainingUncovered: [{ path: "src/export.ts", deltaUncovered: 40 }] },
        { sha: "s2", uncoveredInTouchedFiles: 0 }
      ]
    });
  });

  it("stops a run on request and refuses to stop a finished one", async () => {
    const created = await app.inject({ method: "POST", url: "/api/repositories", payload: input });
    const repositoryId = created.json().repository.id as string;
    const queued = await app.inject({ method: "POST", url: `/api/repositories/${repositoryId}/runs`, payload: {} });
    const runId = queued.json().run.id as string;

    const stopped = await app.inject({ method: "POST", url: `/api/runs/${runId}/cancel` });
    expect(stopped.statusCode).toBe(202);
    expect(stopped.json().stopped).toBe(true);
    expect(stopped.json().run.status).toBe("interrupted");

    const again = await app.inject({ method: "POST", url: `/api/runs/${runId}/cancel` });
    expect(again.statusCode).toBe(409);

    const missing = await app.inject({ method: "POST", url: "/api/runs/does-not-exist/cancel" });
    expect(missing.statusCode).toBe(404);
  });

  it("flags an in-flight run for the worker instead of ending it in the API", async () => {
    const created = await app.inject({ method: "POST", url: "/api/repositories", payload: input });
    const repositoryId = created.json().repository.id as string;
    const queued = await app.inject({ method: "POST", url: `/api/repositories/${repositoryId}/runs`, payload: {} });
    const runId = queued.json().run.id as string;
    database.claimNextRun();

    const response = await app.inject({ method: "POST", url: `/api/runs/${runId}/cancel` });
    expect(response.statusCode).toBe(202);
    expect(response.json().stopped).toBe(false);
    expect(response.json().run.cancelRequested).toBe(true);
    expect(response.json().run.status).toBe("cloning");
  });

  it("manages application groups and rejects duplicate names", async () => {
    const created = await app.inject({ method: "POST", url: "/api/repositories", payload: input });
    const repositoryId = created.json().repository.id as string;

    const empty = await app.inject({ method: "GET", url: `/api/repositories/${repositoryId}/app-groups` });
    expect(empty.json().appGroups).toEqual([]);

    const saved = await app.inject({
      method: "POST",
      url: `/api/repositories/${repositoryId}/app-groups`,
      payload: { name: "Nightly", appNames: ["App"] }
    });
    expect(saved.statusCode).toBe(201);
    const groupId = saved.json().appGroup.id as string;

    const duplicate = await app.inject({
      method: "POST",
      url: `/api/repositories/${repositoryId}/app-groups`,
      payload: { name: "nightly", appNames: ["App"] }
    });
    expect(duplicate.statusCode).toBe(409);

    const empties = await app.inject({
      method: "POST",
      url: `/api/repositories/${repositoryId}/app-groups`,
      payload: { name: "Empty", appNames: [] }
    });
    expect(empties.statusCode).toBe(400);

    const renamed = await app.inject({
      method: "PATCH",
      url: `/api/app-groups/${groupId}`,
      payload: { name: "Nightly smoke" }
    });
    expect(renamed.json().appGroup.name).toBe("Nightly smoke");
    expect(renamed.json().appGroup.appNames).toEqual(["App"]);

    const second = await app.inject({
      method: "POST",
      url: `/api/repositories/${repositoryId}/app-groups`,
      payload: { name: "Frontend", appNames: ["App"] }
    });
    const secondId = second.json().appGroup.id as string;
    const order = (groupIds: unknown) =>
      app.inject({ method: "PUT", url: `/api/repositories/${repositoryId}/app-groups/order`, payload: { groupIds } });
    const reordered = await order([secondId, groupId]);
    expect(reordered.json().appGroups.map((group: { name: string }) => group.name)).toEqual(["Frontend", "Nightly smoke"]);
    expect((await order([groupId])).statusCode).toBe(409);
    expect((await order([groupId, groupId])).statusCode).toBe(400);

    const detail = await app.inject({ method: "GET", url: `/api/repositories/${repositoryId}` });
    expect(detail.json().repository.appGroups.map((group: { id: string }) => group.id)).toEqual([secondId, groupId]);
    await app.inject({ method: "DELETE", url: `/api/app-groups/${secondId}` });

    const removed = await app.inject({ method: "DELETE", url: `/api/app-groups/${groupId}` });
    expect(removed.statusCode).toBe(204);
    const missing = await app.inject({ method: "PATCH", url: `/api/app-groups/${groupId}`, payload: { name: "X" } });
    expect(missing.statusCode).toBe(404);
  });
});
