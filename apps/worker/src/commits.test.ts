import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QaBuddyDatabase } from "@qa-buddy/db";
import type { RepositoryInput } from "@qa-buddy/shared";
import { GitHubRequestError, githubCommitSource, ingestCommits, type CommitSource, type CompareCommit } from "./commits.js";

const input: RepositoryInput = {
  name: "Platform",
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
  apps: [{ name: "Web", workingDirectory: "apps/web", testCommand: "npm test", coverageFormat: "istanbul-summary-json", coveragePath: "coverage/coverage-summary.json" }]
};

const commit = (sha: string, parentCount = 1): CompareCommit => ({ sha, message: `[WEB-${sha.length}] Change ${sha} (#${sha.length})`, committedAt: "2026-12-01T00:00:00.000Z", parentCount });

/** A fake GitHub: the commits after each base up to each head. */
function fakeSource(ranges: Record<string, CompareCommit[]>, files: Record<string, string[]> = {}) {
  const calls: string[] = [];
  const source: CommitSource = {
    compare: vi.fn(async (base: string, head: string, page: number) => {
      calls.push(`compare ${base}...${head} p${page}`);
      const all = ranges[`${base}...${head}`] ?? [];
      return { commits: all.slice((page - 1) * 100, page * 100), total: all.length };
    }),
    commitFiles: vi.fn(async (sha: string) => {
      calls.push(`files ${sha}`);
      return files[sha] ?? [`apps/web/src/${sha}.ts`];
    })
  };
  return { source, calls };
}

describe("commit history", () => {
  let directory: string;
  let database: QaBuddyDatabase;
  let repositoryId: string;

  /** A completed run of `ref` at `sha`, recorded at `at`. */
  const measure = (sha: string, at: string, ref = "main") => {
    const run = database.createRun(repositoryId, ref);
    database.claimNextRun();
    database.updateRun(run.id, { resolvedSha: sha, dirty: false });
    database.finishAppRun(run.appRuns[0]!.id, {
      status: "passed",
      exitCode: 0,
      coverage: { lines: { covered: 1, total: 2, percent: 50 }, statements: null, functions: null, branches: null }
    });
    database.updateRun(run.id, { status: "passed", finished: true });
    database.connection.prepare("UPDATE coverage_history SET recorded_at = ? WHERE run_id = ?").run(at, run.id);
    return run.id;
  };

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), "qa-buddy-commits-"));
    database = new QaBuddyDatabase(path.join(directory, "test.sqlite"));
    repositoryId = database.createRepository(input).id;
  });

  afterEach(() => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("fetches the newest ranges first, then stitches commits between any two measured commits", async () => {
    measure("s1", "2026-12-01T00:00:00.000Z");
    measure("s1", "2026-12-02T00:00:00.000Z");
    measure("s2", "2026-12-03T00:00:00.000Z");
    measure("other", "2026-12-03T06:00:00.000Z", "release");
    measure("s3", "2026-12-04T00:00:00.000Z");
    const { source, calls } = fakeSource({ "s1...s2": [commit("c1"), commit("s2")], "s2...s3": [commit("merge", 2), commit("c3"), commit("s3")] });

    const result = await ingestCommits({ database, repositoryId, ref: "main", source });

    expect(result).toEqual({ ranges: 2, commits: 5, requests: 6, error: null });
    expect(calls).toEqual(["compare s2...s3 p1", "files c3", "files s3", "compare s1...s2 p1", "files c1", "files s2"]);
    const between = database.commitsBetween(repositoryId, "main", "s1", "s3");
    expect(between.complete).toBe(true);
    expect(between.commits.map((one) => [one.sha, one.files, one.pullRequest])).toEqual([
      ["c1", ["apps/web/src/c1.ts"], 2],
      ["s2", ["apps/web/src/s2.ts"], 2],
      ["merge", null, 5],
      ["c3", ["apps/web/src/c3.ts"], 2],
      ["s3", ["apps/web/src/s3.ts"], 2]
    ]);
    expect(database.listMissingCommitRanges(repositoryId, "main")).toEqual([]);
  });

  it("stops at the request budget, keeps what it fetched and finishes on a later run without refetching", async () => {
    measure("s1", "2026-12-01T00:00:00.000Z");
    measure("s2", "2026-12-02T00:00:00.000Z");
    const { source, calls } = fakeSource({ "s1...s2": [commit("c1"), commit("c2"), commit("s2")] });

    expect(await ingestCommits({ database, repositoryId, ref: "main", source, budget: 3 })).toMatchObject({ ranges: 0, commits: 2 });
    expect(database.commitsBetween(repositoryId, "main", "s1", "s2").complete).toBe(false);

    calls.length = 0;
    expect(await ingestCommits({ database, repositoryId, ref: "main", source, budget: 10 })).toMatchObject({ ranges: 1, commits: 1 });
    expect(calls).toEqual(["compare s1...s2 p1", "files s2"]);
    expect(database.commitsBetween(repositoryId, "main", "s1", "s2")).toMatchObject({ complete: true, commits: [{ sha: "c1" }, { sha: "c2" }, { sha: "s2" }] });
  });

  it("records a GitHub failure and leaves the range to retry", async () => {
    measure("s1", "2026-12-01T00:00:00.000Z");
    measure("s2", "2026-12-02T00:00:00.000Z");
    const source: CommitSource = {
      compare: async () => {
        throw new GitHubRequestError("GitHub API returned HTTP 404 for /compare/s1...s2", 404);
      },
      commitFiles: async () => []
    };
    expect(await ingestCommits({ database, repositoryId, ref: "main", source })).toMatchObject({ ranges: 0, error: "GitHub API returned HTTP 404 for /compare/s1...s2" });
    expect(database.listMissingCommitRanges(repositoryId, "main")).toHaveLength(1);
  });

  it("calls GitHub's REST API with the token, and includes a renamed file's old path", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) =>
      String(url).includes("/compare/")
        ? Response.json({ total_commits: 1, commits: [{ sha: "c1", parents: [{}], commit: { message: "Fix (#4)", committer: { date: "2026-12-01T00:00:00Z" } } }] })
        : Response.json({ files: [{ filename: "src/new.ts", previous_filename: "src/old.ts" }] })
    );
    const source = githubCommitSource("https://github.com/example/platform.git", "secret", fetchMock as typeof fetch)!;

    expect(await source.compare("a", "b", 2)).toEqual({ total: 1, commits: [{ sha: "c1", message: "Fix (#4)", committedAt: "2026-12-01T00:00:00Z", parentCount: 1 }] });
    expect(await source.commitFiles("c1")).toEqual(["src/new.ts", "src/old.ts"]);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.github.com/repos/example/platform/compare/a...b?per_page=100&page=2");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer secret");
    expect(githubCommitSource("https://gitlab.com/example/platform.git", "secret")).toBeNull();
  });
});
