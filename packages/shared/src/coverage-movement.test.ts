import { describe, expect, it } from "vitest";
import {
  buildMovementSeries,
  compareAll,
  compareApp,
  comparePeriod,
  movementPeriods,
  movementWindowRange,
  summarizeMovement,
  type MovementSeries
} from "./coverage-movement.js";
import type { CoverageHistoryEntry } from "./types.js";

const day = (date: string) => `${date}T12:00:00.000Z`;
const at = (date: string) => Date.parse(day(date));

function entry(
  runId: string,
  date: string,
  appName: string,
  covered: number,
  total: number,
  overrides: Partial<CoverageHistoryEntry> = {}
): CoverageHistoryEntry {
  const lines = { covered, total, percent: (covered / total) * 100 };
  return {
    runId,
    appName,
    requestedRef: "main",
    resolvedSha: `sha-${runId}`,
    useLocalWorkingTree: false,
    dirty: false,
    recordedAt: day(date),
    coverage: { lines, statements: null, functions: null, branches: null },
    tests: { total: 10, passed: 10, failed: 0 },
    ...overrides
  };
}

function series(appName: string, points: Array<[string, number, number]>): MovementSeries {
  return {
    appName,
    points: points.map(([date, covered, total], index) => ({
      runId: `${appName}-${index}`,
      recordedAt: day(date),
      resolvedSha: null,
      covered,
      total,
      tests: null
    }))
  };
}

describe("buildMovementSeries", () => {
  it("keeps only clean runs of the default ref, per app, oldest first", () => {
    const built = buildMovementSeries(
      [
        entry("r2", "2026-11-02", "web", 6, 10),
        entry("r1", "2026-11-01", "web", 5, 10),
        entry("r1", "2026-11-01", "Api", 1, 4),
        entry("r3", "2026-11-03", "web", 9, 10, { useLocalWorkingTree: true }),
        entry("r4", "2026-11-04", "web", 9, 10, { dirty: true }),
        entry("r5", "2026-11-05", "web", 9, 10, { requestedRef: "release" }),
        entry("r6", "2026-11-06", "api", 0, 0)
      ],
      "lines",
      "main"
    );
    expect(built.map((one) => [one.appName, one.points.map((point) => point.runId)])).toEqual([
      ["Api", ["r1"]],
      ["web", ["r1", "r2"]]
    ]);
  });
});

describe("compareApp", () => {
  it("calls new code shipped without matching tests untested growth, measured in uncovered lines", () => {
    const movement = compareApp(series("pdf", [["2026-11-01", 200, 500], ["2026-11-08", 300, 900]]), at("2026-11-01"), at("2026-11-08"))!;
    expect(movement).toMatchObject({ kind: "slipping", cause: "untested-growth", deltaTotal: 400, deltaCovered: 100, deltaUncovered: 300 });
    expect(movement.deltaPoints).toBeCloseTo(-6.67, 2);
  });

  it("separates lost tests, growth with lost tests, and size jumps", () => {
    const lost = compareApp(series("a", [["2026-11-01", 900, 1000], ["2026-11-02", 850, 1000]]), at("2026-11-01"), at("2026-11-02"));
    const both = compareApp(series("b", [["2026-11-01", 900, 1000], ["2026-11-02", 880, 1100]]), at("2026-11-01"), at("2026-11-02"));
    const jump = compareApp(series("c", [["2026-11-01", 5000, 10000], ["2026-11-02", 5100, 13000]]), at("2026-11-01"), at("2026-11-02"));
    expect([lost?.cause, both?.cause, jump?.cause]).toEqual(["tests-lost", "growth-and-tests-lost", "size-jump"]);
  });

  it("does not call a big percentage drop in a tiny app slipping", () => {
    const movement = compareApp(series("iframe", [["2026-11-01", 10, 10], ["2026-11-02", 16, 17]]), at("2026-11-01"), at("2026-11-02"));
    expect(movement).toMatchObject({ kind: "small-dip", cause: null, deltaUncovered: 1 });
  });

  it("does not call a large but proportionally small growth a size jump", () => {
    const movement = compareApp(series("api", [["2026-11-01", 30000, 45000], ["2026-11-02", 30100, 46000]]), at("2026-11-01"), at("2026-11-02"));
    expect(movement?.cause).toBe("untested-growth");
  });

  it("compares against the last measurement at or before each moment", () => {
    const app = series("web", [["2026-11-01", 50, 100], ["2026-11-03", 40, 100], ["2026-11-06", 60, 100]]);
    const movement = compareApp(app, at("2026-11-02"), at("2026-11-05"))!;
    expect(movement.from?.recordedAt).toBe(day("2026-11-01"));
    expect(movement.to.recordedAt).toBe(day("2026-11-03"));
    expect(movement.deltaUncovered).toBe(10);
  });

  it("reports an app first measured inside the period as new, and nothing before its first run", () => {
    const app = series("web", [["2026-11-05", 50, 100]]);
    expect(compareApp(app, at("2026-11-01"), at("2026-11-06"))).toMatchObject({ kind: "new", from: null, deltaPoints: null });
    expect(compareApp(app, at("2026-10-01"), at("2026-11-01"))).toBeNull();
  });

  it("holds an app that did not run in the period", () => {
    const app = series("web", [["2026-11-01", 50, 100]]);
    expect(compareApp(app, at("2026-11-02"), at("2026-11-09"))).toMatchObject({ kind: "holding", deltaPoints: 0, deltaUncovered: 0 });
  });

  it("marks the span of runs where uncovered code grew, ignoring improvements on either side", () => {
    const app = series("web", [
      ["2026-11-01", 80, 100],
      ["2026-11-02", 85, 100],
      ["2026-11-03", 85, 130],
      ["2026-11-04", 86, 140],
      ["2026-11-05", 96, 140]
    ]);
    const movement = compareApp(app, at("2026-11-01"), at("2026-11-05"))!;
    expect(movement.kind).toBe("slipping");
    expect([movement.slipFrom?.runId, movement.slipTo?.runId]).toEqual(["web-1", "web-3"]);
  });

  it("treats a slip as explained once notes cover enough of its growth, in any period that includes it", () => {
    const app = series("web", [["2026-11-01", 80, 100], ["2026-11-02", 80, 130], ["2026-11-03", 80, 132]]);
    const note = { appName: "WEB", fromRecordedAt: day("2026-11-01"), toRecordedAt: day("2026-11-02") };

    const week = compareApp(app, at("2026-11-01"), at("2026-11-03"), [note])!;
    expect(week).toMatchObject({ kind: "slipping", explainedUncovered: 30, explained: true });

    const unexplained = compareApp(app, at("2026-11-02"), at("2026-11-03"), [note]);
    expect(unexplained).toMatchObject({ explainedUncovered: 0, explained: false });
  });

  it("leaves a slip unexplained when notes cover only part of it", () => {
    const app = series("web", [["2026-11-01", 80, 100], ["2026-11-02", 80, 110], ["2026-11-03", 80, 140]]);
    const note = { appName: "web", fromRecordedAt: day("2026-11-01"), toRecordedAt: day("2026-11-02") };
    expect(compareApp(app, at("2026-11-01"), at("2026-11-03"), [note])).toMatchObject({ explainedUncovered: 10, explained: false });
  });
});

describe("compareAll and summarizeMovement", () => {
  const apps = [
    series("small", [["2026-11-01", 80, 100], ["2026-11-02", 80, 120]]),
    series("big", [["2026-11-01", 800, 1000], ["2026-11-02", 800, 1200]]),
    series("jump", [["2026-11-01", 800, 1000], ["2026-11-02", 800, 2000]]),
    series("better", [["2026-11-01", 50, 100], ["2026-11-02", 70, 100]]),
    series("fresh", [["2026-11-02", 10, 10]])
  ];

  it("ranks unexplained slips by uncovered growth, with size jumps after them", () => {
    const ranked = compareAll(apps, at("2026-11-01"), at("2026-11-02"));
    expect(ranked.map((movement) => movement.appName)).toEqual(["big", "small", "jump", "better", "fresh"]);
  });

  it("counts size jumps apart from slips, so a likely change in what is measured does not inflate added uncovered code", () => {
    const summary = summarizeMovement(compareAll(apps, at("2026-11-01"), at("2026-11-02")));
    expect(summary).toMatchObject({ slipping: 2, sizeJumps: 1, explained: 0, addedUncovered: 220 });
  });

  it("weights totals by size and counts only unexplained slips toward added uncovered code", () => {
    const note = { appName: "jump", fromRecordedAt: day("2026-11-01"), toRecordedAt: day("2026-11-02") };
    const summary = summarizeMovement(compareAll(apps, at("2026-11-01"), at("2026-11-02"), [note]));
    expect(summary).toMatchObject({ apps: 4, slipping: 2, explained: 1, improving: 1, sizeJumps: 0, addedUncovered: 220 });
    expect(summary.fromPercent).toBeCloseTo((1730 / 2200) * 100, 5);
    expect(summary.toPercent).toBeCloseTo((1750 / 3420) * 100, 5);
  });
});

describe("windows and periods", () => {
  const apps = [
    series("web", [["2026-11-02", 1, 2], ["2026-11-10", 1, 2], ["2026-11-24", 1, 2]]),
    series("api", [["2026-11-17", 1, 2]])
  ];

  it("ends every window at the latest measurement", () => {
    expect(movementWindowRange(apps, "7d")).toEqual({ from: at("2026-11-17"), to: at("2026-11-24") });
    expect(movementWindowRange(apps, "run")).toEqual({ from: at("2026-11-17"), to: at("2026-11-24") });
    expect(movementWindowRange(apps, "all")).toEqual({ from: at("2026-11-02"), to: at("2026-11-24") });
    expect(movementWindowRange([], "7d")).toBeNull();
  });

  it("splits history into Monday-start weeks and calendar months in UTC", () => {
    expect(movementPeriods(apps, "week").map((period) => period.start.slice(0, 10))).toEqual(["2026-11-02", "2026-11-09", "2026-11-16", "2026-11-23"]);
    expect(movementPeriods(apps, "month")).toEqual([{ start: "2026-11-01T00:00:00.000Z", end: "2026-12-01T00:00:00.000Z" }]);
  });

  it("compares a period's last measurement with the last one before it started", () => {
    const app = series("web", [["2026-11-06", 50, 100], ["2026-11-09", 40, 100], ["2026-11-15", 30, 100]]);
    const [first, second] = movementPeriods([app], "week");
    expect(comparePeriod(app, first!)?.kind).toBe("new");
    expect(comparePeriod(app, second!)).toMatchObject({ kind: "slipping", deltaUncovered: 20 });
  });
});
