import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CoverageFileEntry, RepositoryInput } from "@qa-buddy/shared";
import { QaBuddyDatabase } from "./database.js";

const input: RepositoryInput = {
  name: "Example platform",
  githubUrl: "https://github.com/example/platform.git",
  defaultRef: "main",
  additionalWorkspaces: [],
  excludedWorkspaces: [],
  runnerImage: "node:22-bookworm",
  setupCommand: "npm ci",
  testWorkerLimit: 2,
  timeoutMinutes: 30,
  environmentAllowlist: [],
  autoDetect: false,
  apps: [
    {
      name: "Web",
      workingDirectory: "apps/web",
      testCommand: "npm test",
      coverageFormat: "istanbul-summary-json",
      coveragePath: "coverage/coverage-summary.json"
    }
  ]
};

const file = (filePath: string, covered: number, total: number): CoverageFileEntry => ({
  path: filePath,
  lines: { covered, total, percent: null },
  statements: null,
  functions: null,
  branches: null
});

describe("per-file coverage history", () => {
  let directory: string;
  let database: QaBuddyDatabase;
  let repositoryId: string;

  const capture = (runId: string, files: CoverageFileEntry[], requestedRef = "main", appName = "Web") =>
    database.replaceCoverageSnapshot(repositoryId, appName, {
      runId,
      resolvedSha: `sha-${runId}`,
      coverageFormat: "istanbul-summary-json",
      coveragePath: "coverage/coverage-summary.json",
      summary: { lines: null, statements: null, functions: null, branches: null },
      files,
      requestedRef
    });
  const fileRuns = () =>
    database.connection.prepare("SELECT run_id, changed_count FROM coverage_file_runs ORDER BY seq").all() as Array<{ run_id: string; changed_count: number }>;
  const lines = (runA: string, runB: string) =>
    database.compareCoverageFiles(repositoryId, "web", runA, runB).files.map((change) => [
      change.path,
      change.before?.lines?.covered ?? null,
      change.after?.lines?.covered ?? null
    ]);

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), "qa-buddy-file-history-"));
    database = new QaBuddyDatabase(path.join(directory, "test.sqlite"));
    repositoryId = database.createRepository(input).id;
  });

  afterEach(() => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("stores only the files that changed since the app's previous default-ref run", () => {
    capture("r1", [file("a.ts", 5, 10), file("b.ts", 0, 4)]);
    capture("r2", [file("a.ts", 5, 10), file("b.ts", 2, 4), file("c.ts", 0, 30)]);
    capture("r3", [file("a.ts", 5, 10), file("c.ts", 0, 30)]);

    expect(fileRuns()).toEqual([
      { run_id: "r1", changed_count: 2 },
      { run_id: "r2", changed_count: 2 },
      { run_id: "r3", changed_count: 1 }
    ]);
    // Removed files compare as gone; unchanged files are left out.
    expect(lines("r1", "r3")).toEqual([
      ["b.ts", 0, null],
      ["c.ts", null, 0]
    ]);
    expect(lines("r2", "r3")).toEqual([["b.ts", 2, null]]);
  });

  it("keeps other refs out of the history while still replacing the snapshot", () => {
    capture("r1", [file("a.ts", 5, 10)]);
    capture("release", [file("a.ts", 9, 10)], "release/1.0");
    capture("r2", [file("a.ts", 6, 10)]);

    expect(fileRuns().map((run) => run.run_id)).toEqual(["r1", "r2"]);
    expect(lines("r1", "r2")).toEqual([["a.ts", 5, 6]]);
    expect(database.listCoverageSnapshots(repositoryId)[0]?.runId).toBe("r2");
  });

  it("says where history starts when the earlier run predates it", () => {
    capture("r1", [file("a.ts", 5, 10)]);
    const comparison = database.compareCoverageFiles(repositoryId, "Web", "before-history", "r1");
    expect(comparison).toMatchObject({ from: null, to: { runId: "r1", resolvedSha: "sha-r1" }, files: [] });
    expect(comparison.historyStart).toEqual(expect.any(String));
  });

  it("thins runs older than 90 days to the last of each week without changing what kept runs show", () => {
    capture("w1-mon", [file("a.ts", 1, 10), file("b.ts", 0, 5)]);
    capture("w1-wed", [file("a.ts", 2, 10), file("b.ts", 0, 5)]);
    capture("w1-fri", [file("a.ts", 2, 10), file("b.ts", 3, 5)]);
    capture("w2-mon", [file("a.ts", 4, 10), file("b.ts", 3, 5)]);
    capture("recent", [file("a.ts", 9, 10)]);
    const setCaptured = database.connection.prepare("UPDATE coverage_file_runs SET captured_at = ? WHERE run_id = ?");
    setCaptured.run("2026-06-01T12:00:00.000Z", "w1-mon");
    setCaptured.run("2026-06-03T12:00:00.000Z", "w1-wed");
    setCaptured.run("2026-06-05T12:00:00.000Z", "w1-fri");
    setCaptured.run("2026-06-08T12:00:00.000Z", "w2-mon");
    setCaptured.run("2026-12-01T12:00:00.000Z", "recent");
    const before = lines("w1-fri", "recent");

    expect(database.thinFileHistory(repositoryId, "Web", "2026-12-10T00:00:00.000Z")).toBe(2);
    expect(fileRuns().map((run) => run.run_id)).toEqual(["w1-fri", "w2-mon", "recent"]);
    expect(lines("w1-fri", "recent")).toEqual(before);
    expect(lines("w1-fri", "w2-mon")).toEqual([["a.ts", 2, 4]]);
  });

  it("seeds history from snapshots of clean default-ref runs when the table is created", () => {
    const run = database.createRun(repositoryId);
    database.claimNextRun();
    database.finishAppRun(run.appRuns[0]!.id, {
      status: "passed",
      exitCode: 0,
      coverage: { lines: { covered: 5, total: 10, percent: 50 }, statements: null, functions: null, branches: null }
    });
    database.updateRun(run.id, { status: "passed", finished: true });
    capture(run.id, [file("a.ts", 5, 10)]);
    database.connection.exec(
      "DROP TABLE coverage_file_changes; DROP TABLE coverage_file_runs; DELETE FROM schema_migrations WHERE version = 23;"
    );
    database.close();
    database = new QaBuddyDatabase(path.join(directory, "test.sqlite"));

    expect(fileRuns()).toEqual([{ run_id: run.id, changed_count: 1 }]);
    capture("next", [file("a.ts", 7, 12)]);
    expect(lines(run.id, "next")).toEqual([["a.ts", 5, 7]]);
  });
});
