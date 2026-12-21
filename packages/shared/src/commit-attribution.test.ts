import { describe, expect, it } from "vitest";
import { attributeCommits, commonDirectory, describeCommit, isTestConfigFile } from "./commit-attribution.js";
import type { FileMovement } from "./file-movement.js";
import type { StoredCommit } from "./types.js";

const commit = (sha: string, subject: string, files: string[] | null, overrides: Partial<StoredCommit> = {}): StoredCommit => ({
  sha,
  ...describeCommit(subject),
  committedAt: `2026-12-0${sha.length}T12:00:00.000Z`,
  parentCount: 1,
  files,
  filesTruncated: false,
  ...overrides
});

const moved = (path: string, deltaUncovered: number): FileMovement => ({
  path,
  kind: "grew",
  before: { covered: 0, total: 0 },
  after: { covered: 0, total: deltaUncovered },
  deltaTotal: deltaUncovered,
  deltaCovered: 0,
  deltaUncovered
});

describe("describeCommit", () => {
  it("reads the subject, the PR number of squash and merge commits, and ticket keys", () => {
    expect(describeCommit("[RPM-5776] Stop dropping rows (#3013)\n\nLonger body IDP-1")).toEqual({
      subject: "[RPM-5776] Stop dropping rows (#3013)",
      pullRequest: 3013,
      ticketKeys: ["RPM-5776"]
    });
    expect(describeCommit("Merge pull request #9 from someone/branch").pullRequest).toBe(9);
    expect(describeCommit("Use UTF-8 everywhere")).toEqual({ subject: "Use UTF-8 everywhere", pullRequest: null, ticketKeys: [] });
  });
});

describe("attributeCommits", () => {
  const files = [moved("apps/pdf/src/export.ts", 120), moved("apps/pdf/src/report.ts", 40), moved("apps/pdf/src/fixed.ts", -10)];

  it("keeps commits that touched the app, those touching files that gained the most untested code first", () => {
    const result = attributeCommits(
      [
        commit("a", "[PDF-1] Add export (#10)", ["apps/pdf/src/export.ts", "apps/pdf/src/export.test.ts"]),
        commit("bb", "[PDF-2] Tidy report (#11)", ["apps/pdf/src/report.ts", "apps/pdf/src/fixed.ts"]),
        commit("ccc", "Other app (#12)", ["apps/web/src/page.tsx"]),
        commit("dddd", "Both (#13)", ["apps/pdf/src/export.ts", "apps/pdf/src/report.ts"])
      ],
      files,
      "apps/pdf"
    );

    expect(result.map((one) => [one.sha, one.uncoveredInTouchedFiles, one.touchedFiles])).toEqual([
      ["dddd", 160, 2],
      ["a", 120, 2],
      ["bb", 40, 2]
    ]);
    expect(result[0]?.filesGainingUncovered).toEqual([
      { path: "apps/pdf/src/export.ts", deltaUncovered: 120 },
      { path: "apps/pdf/src/report.ts", deltaUncovered: 40 }
    ]);
    expect(result[1]).toMatchObject({ pullRequest: 10, ticketKeys: ["PDF-1"], configFiles: [], filesUnknown: false });
  });

  it("flags test config changes in the app or at the root, and not in other apps", () => {
    const result = attributeCommits(
      [
        commit("a", "Exclude generated code", ["apps/pdf/vitest.config.ts"]),
        commit("bb", "Root Jest preset", ["jest.config.base.js"]),
        commit("ccc", "Web config", ["apps/web/vite.config.ts"])
      ],
      [],
      "apps/pdf"
    );
    // Equal otherwise, so the newer commit comes first.
    expect(result.map((one) => [one.sha, one.configFiles])).toEqual([
      ["bb", ["jest.config.base.js"]],
      ["a", ["apps/pdf/vitest.config.ts"]]
    ]);
  });

  it("does not match a sibling folder that shares the app's name as a prefix", () => {
    expect(attributeCommits([commit("a", "x", ["apps/pdf-tools/src/a.ts"])], [], "apps/pdf")).toEqual([]);
  });

  it("drops merge commits whose files are unknown, since their branch commits carry the files", () => {
    expect(attributeCommits([commit("a", "Merge pull request #5 from x/y", null, { parentCount: 2 })], files, "apps/pdf")).toEqual([]);
  });
});

describe("helpers", () => {
  it("recognises test and coverage config files", () => {
    expect(["apps/a/vitest.config.mts", "jest.config.js", ".nycrc.json", "apps/a/vite.config.ts"].every(isTestConfigFile)).toBe(true);
    expect(["apps/a/src/config.ts", "package.json", "apps/a/jest.setup.ts"].some(isTestConfigFile)).toBe(false);
  });

  it("finds the deepest folder that every path shares", () => {
    expect(commonDirectory(["apps/pdf/src/a.ts", "apps/pdf/src/lib/b.ts"])).toBe("apps/pdf/src");
    expect(commonDirectory(["apps/a/x.ts", "libs/b/y.ts"])).toBe("");
  });
});
