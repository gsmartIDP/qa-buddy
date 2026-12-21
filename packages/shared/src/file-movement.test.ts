import { describe, expect, it } from "vitest";
import { fileMovement } from "./file-movement.js";
import type { CoverageFileChange, CoverageFileCounts } from "./types.js";

const at = (covered: number, total: number): CoverageFileCounts => ({
  lines: { covered, total, percent: null },
  statements: null,
  functions: null,
  branches: { covered: 0, total: 2, percent: 0 }
});
const change = (path: string, before: CoverageFileCounts | null, after: CoverageFileCounts | null): CoverageFileChange => ({ path, before, after });

describe("fileMovement", () => {
  it("classifies each file and ranks the most new uncovered code first, summing to the app's change", () => {
    const summary = fileMovement(
      [
        change("src/export.ts", null, at(0, 120)),
        change("src/report.ts", at(40, 50), at(40, 90)),
        change("src/auth.ts", at(30, 30), at(10, 30)),
        change("src/old.ts", at(5, 20), null),
        change("src/list.ts", at(10, 20), at(20, 20)),
        change("src/moved.ts", at(10, 20), at(15, 25))
      ],
      "lines"
    );

    expect(summary.files.map((file) => [file.path, file.kind, file.deltaUncovered])).toEqual([
      ["src/export.ts", "new", 120],
      ["src/report.ts", "grew", 40],
      ["src/auth.ts", "lost-coverage", 20],
      ["src/moved.ts", "changed", 0],
      ["src/list.ts", "improved", -10],
      ["src/old.ts", "removed", -15]
    ]);
    expect(summary).toMatchObject({ newFiles: 1, removedFiles: 1, deltaUncovered: 155, deltaTotal: 145, bulkFolder: null });
  });

  it("leaves out files whose counts moved only in another metric", () => {
    const branchesOnly = change("src/a.ts", at(5, 10), { ...at(5, 10), branches: { covered: 2, total: 2, percent: 100 } });
    expect(fileMovement([branchesOnly], "lines").files).toEqual([]);
    expect(fileMovement([branchesOnly], "branches").files).toMatchObject([{ kind: "improved", deltaUncovered: -2 }]);
  });

  it("names the deepest folder whose added files carry most of a size jump", () => {
    const generated = Array.from({ length: 6 }, (_, index) => change(`apps/api/src/generated/client/model${index}.ts`, null, at(0, 100)));
    const summary = fileMovement([...generated, change("apps/api/src/users.ts", at(50, 100), at(50, 150))], "lines");
    expect(summary.bulkFolder).toEqual({ folder: "apps/api/src/generated/client", newFiles: 6, removedFiles: 0, deltaTotal: 600 });
  });

  it("does not call a few new files a bulk change", () => {
    const few = Array.from({ length: 4 }, (_, index) => change(`apps/api/src/feature/part${index}.ts`, null, at(0, 100)));
    expect(fileMovement(few, "lines").bulkFolder).toBeNull();
  });
});
