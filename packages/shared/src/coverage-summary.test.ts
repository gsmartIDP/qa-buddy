import { describe, expect, it } from "vitest";
import { buildCoverageSummaryTable, coverageSummaryCsv, describeCoverageSummary, type SummaryAbout } from "./coverage-summary.js";
import { buildCoverageTrend, sliceTrend } from "./coverage-trends.js";
import type { CoverageHistoryEntry } from "./types.js";

const metric = (covered: number, total: number) => ({ covered, total, percent: Math.round((covered / total) * 1_000) / 10 });

/** Branches use `branches`; the other three metrics share `lines`, so rows show distinct values. */
function entry(runId: string, day: number, appName: string, lines: [number, number], branches: [number, number] | null = lines): CoverageHistoryEntry {
  return {
    runId,
    appName,
    requestedRef: "main",
    resolvedSha: null,
    useLocalWorkingTree: false,
    dirty: false,
    recordedAt: `2026-10-${String(day).padStart(2, "0")}T12:00:00.000Z`,
    coverage: { lines: metric(...lines), statements: metric(...lines), functions: metric(...lines), branches: branches && metric(...branches) },
    tests: { total: 1, passed: 1, failed: 0 }
  };
}

const history = [
  entry("r1", 1, "@acme/web", [50, 100], [40, 100]),
  entry("r1", 1, "@acme/api", [10, 100]),
  entry("r2", 10, "@acme/web", [60, 100], [46, 100]),
  entry("r3", 20, "@acme/api", [30, 100]),
  entry("r3", 20, "admin", [70, 100])
];

describe("buildCoverageSummaryTable", () => {
  it("labels apps by workspace folder when known and sorts by that label", () => {
    const table = buildCoverageSummaryTable(history, {
      since: null,
      includeAll: false,
      appDirectories: { "@acme/web": "apps/web", "@ACME/API": "libs/api" }
    });
    // admin has no known folder, so it keeps its name.
    expect(table.rows.map((row) => [row.name, row.label])).toEqual([
      ["admin", "admin"],
      ["@acme/web", "apps/web"],
      ["@acme/api", "libs/api"]
    ]);
  });

  it("lists all apps, then groups, then apps alphabetically", () => {
    const table = buildCoverageSummaryTable(history, { since: null, groups: [{ name: "Frontend", appNames: ["@acme/web", "admin"] }] });
    expect(table.rows.map((row) => `${row.kind}:${row.name}`)).toEqual(["all:All apps", "group:Frontend", "app:@acme/api", "app:@acme/web", "app:admin"]);
    expect(table.since).toBe("2026-10-01T12:00:00.000Z");
    expect(table.until).toBe("2026-10-20T12:00:00.000Z");
  });

  it("matches the trend chart's latest value and its change since the first run in range", () => {
    const table = buildCoverageSummaryTable(history, { since: null });
    const all = table.rows[0]!;
    const chart = buildCoverageTrend(history, "branches").points.map((point) => point.total?.percent);
    expect(all.metrics.branches).toEqual({ percent: chart[chart.length - 1], change: Math.round((chart[chart.length - 1]! - chart[0]!) * 10) / 10 });
    // 60 + 30 + 70 of 300 lines now, against 50 + 10 of 200 at the first run.
    expect(all.metrics.lines).toEqual({ percent: 53.3, change: 23.3 });
    expect(table.rows.find((row) => row.name === "@acme/web")!.metrics.branches).toEqual({ percent: 46, change: 6 });
  });

  it("measures change from the range start, carrying in values from before it", () => {
    const table = buildCoverageSummaryTable(history, { since: "2026-10-05T00:00:00.000Z" });
    // api last ran on day 1 (10%); it is carried into the range and rose to 30% on day 20.
    expect(table.rows.find((row) => row.name === "@acme/api")!.metrics.lines).toEqual({ percent: 30, change: 20 });
    expect(table.since).toBe(sliceTrend(buildCoverageTrend(history, "lines"), "2026-10-05T00:00:00.000Z").points[0]!.recordedAt);
  });

  it("measures an app that joined mid-range from its first value, and leaves change blank with one value", () => {
    const table = buildCoverageSummaryTable(history, { since: null });
    expect(table.rows.find((row) => row.name === "admin")!.metrics.lines).toEqual({ percent: 70, change: null });
  });

  it("leaves a metric blank when no run reported it", () => {
    const table = buildCoverageSummaryTable([entry("r1", 1, "legacy", [5, 10], null)], { since: null });
    expect(table.rows[1]!.metrics.branches).toEqual({ percent: null, change: null });
    expect(table.rows[1]!.metrics.lines).toEqual({ percent: 50, change: null });
  });

  it("lists slices alone, with no combined row, and skips groups that never ran", () => {
    const table = buildCoverageSummaryTable(history, { since: null, includeAll: false, itemKind: "slice", groups: [] });
    expect(table.rows.every((row) => row.kind === "slice")).toBe(true);
    const withEmptyGroup = buildCoverageSummaryTable(history, { since: null, groups: [{ name: "Mobile", appNames: ["ios"] }] });
    expect(withEmptyGroup.rows.some((row) => row.name === "Mobile")).toBe(false);
  });

  it("is empty when the range has no runs", () => {
    expect(buildCoverageSummaryTable(history, { since: "2027-01-01T00:00:00.000Z" })).toEqual({ since: null, until: null, rows: [] });
  });
});

describe("coverageSummaryCsv", () => {
  it("puts each metric's percent beside its change, dated in the header", () => {
    const table = buildCoverageSummaryTable(history, { since: null, groups: [{ name: "Front, end", appNames: ["@acme/web"] }] });
    const [header, all, group, , web, admin, end] = coverageSummaryCsv(table).split("\r\n");
    expect(header).toBe(
      "App/Area,Branches (%),Branches change since 2026-10-01 (pts),Functions (%),Functions change since 2026-10-01 (pts),Lines (%),Lines change since 2026-10-01 (pts),Statements (%),Statements change since 2026-10-01 (pts)"
    );
    expect(all!.startsWith("All apps,")).toBe(true);
    expect(group).toBe('"Front, end (group)",46,6,60,10,60,10,60,10');
    expect(table.rows[1]!.label).toBe("Front, end (group)");
    expect(web).toBe("@acme/web,46,6,60,10,60,10,60,10");
    expect(admin).toBe("admin,70,,70,,70,,70,");
    expect(end).toBe("");
  });
});

describe("describeCoverageSummary", () => {
  const text = (about: SummaryAbout) =>
    about.blocks.map((block) => (block.kind === "text" ? block.text : block.items.map((item) => `${item.term}: ${item.text}`).join("\n"))).join("\n");

  it("explains the metrics, the dated change, and lists each group's apps by folder", () => {
    const table = buildCoverageSummaryTable(history, {
      since: null,
      groups: [{ name: "Frontend", appNames: ["@acme/web", "admin"] }],
      appDirectories: { "@acme/web": "apps/web", admin: "apps/admin-console" }
    });
    const about = text(describeCoverageSummary(table, { goal: 70 }));
    expect(about).toContain("Branches: decision paths taken");
    expect(about).toContain("change since Oct 1, 2026, in percentage points");
    expect(about).toContain("Groups are combined the same way:\nFrontend: admin-console, web");
    expect(about).toContain("Gray values are below the 70% goal.");
    expect(about).toContain("not how thoroughly they check it");
    expect(about).not.toContain("slice");
  });

  it("leaves out the goal and group lines when there are none", () => {
    const about = text(describeCoverageSummary(buildCoverageSummaryTable(history, { since: null }), { goal: null }));
    expect(about).not.toContain("Gray");
    expect(about).not.toContain("Groups");
  });

  it("explains slices on their own terms, without a dated sentence", () => {
    const table = buildCoverageSummaryTable(history, { since: null, includeAll: false, itemKind: "slice" });
    const about = text(describeCoverageSummary(table, { goal: null }));
    expect(about).toContain("Each slice is the backend code that one frontend app depends on");
    expect(about).toContain("measured four ways: branches, functions, lines, and statements");
    expect(about).toContain("A low slice means the API that the app relies on is thinly tested");
    expect(about).toContain("can't be added up");
    expect(about).not.toMatch(/change since|2026/);
  });
});

