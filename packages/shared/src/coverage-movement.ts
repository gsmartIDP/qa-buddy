import type { CoverageHistoryEntry, CoverageMetricName } from "./types.js";

/**
 * Coverage movement: which apps lost coverage over a period, by how much
 * untested code, and the likely cause. The coverage trend shows levels; this
 * compares two moments so a small drop in one app is not lost among many lines.
 */

/** When a drop counts as slipping, and when a size change suggests a change in what is measured. */
export const movementThresholds = {
  /** Smallest drop, in percentage points, that counts. */
  minPoints: 0.1,
  /** Smallest net growth in uncovered units (lines, branches...) that counts, so tiny apps don't raise alarms. */
  minUncovered: 5,
  /** Measured size change, as a share of the starting size, that suggests what is counted changed... */
  sizeJumpShare: 0.25,
  /** ...when it is also at least this many units. */
  sizeJumpMin: 500
} as const;

/** Comparison periods: since the previous run, the last 7, 30 or 90 days, or all history. */
export const movementWindows = ["run", "7d", "30d", "90d", "all"] as const;
export type MovementWindow = (typeof movementWindows)[number];

export type MovementKind = "slipping" | "small-dip" | "holding" | "improving" | "new";
export type MovementCause = "untested-growth" | "growth-and-tests-lost" | "tests-lost" | "size-jump";
export type MovementGranularity = "week" | "month";

/** One measured run of one app, for one metric. */
export interface MovementPoint {
  runId: string;
  recordedAt: string;
  resolvedSha: string | null;
  covered: number;
  total: number;
  tests: number | null;
}

export interface MovementSeries {
  appName: string;
  points: MovementPoint[];
}

/** The span of runs a note explains for one app. */
export interface MovementNoteSpan {
  appName: string;
  fromRecordedAt: string;
  toRecordedAt: string;
}

export interface AppMovement {
  appName: string;
  kind: MovementKind;
  /** Set for slipping apps only. */
  cause: MovementCause | null;
  /** Null when the app was first measured inside the period. */
  from: MovementPoint | null;
  to: MovementPoint;
  fromPercent: number | null;
  toPercent: number;
  deltaPoints: number | null;
  deltaTotal: number | null;
  deltaCovered: number | null;
  /** Net change in uncovered units; positive means more untested code. */
  deltaUncovered: number | null;
  /** Uncovered growth in steps that saved notes explain. */
  explainedUncovered: number;
  /** A slipping app whose remaining, unexplained growth falls below the threshold. */
  explained: boolean;
  /**
   * The first and last runs between which uncovered code grew. A note saved
   * for this drop covers this span, so any period that includes it shows the
   * drop as explained.
   */
  slipFrom: MovementPoint | null;
  slipTo: MovementPoint | null;
}

export interface MovementSummary {
  /** Apps measured at both ends of the period. */
  apps: number;
  fromPercent: number | null;
  toPercent: number | null;
  slipping: number;
  explained: number;
  improving: number;
  /**
   * Unexplained slips whose measured size jumped. Counted apart from
   * `slipping` and `addedUncovered`, since they usually mean what is counted
   * changed rather than untested code.
   */
  sizeJumps: number;
  /** Net new uncovered units across unexplained slips, size jumps excluded. */
  addedUncovered: number;
}

export interface MovementPeriod {
  /** Inclusive start, UTC. */
  start: string;
  /** Exclusive end, UTC. */
  end: string;
}

const time = (value: string) => Date.parse(value);
const uncovered = (point: MovementPoint) => point.total - point.covered;
const percent = (point: MovementPoint) => (point.covered / point.total) * 100;
const sameApp = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

/**
 * Per-app measurements for one metric from runs of `ref` only. Runs against a
 * local working tree, with uncommitted changes or on other refs would make
 * movement depend on whatever happened to be checked out.
 */
export function buildMovementSeries(entries: CoverageHistoryEntry[], metric: CoverageMetricName, ref: string): MovementSeries[] {
  const byApp = new Map<string, MovementSeries>();
  for (const entry of entries) {
    if (entry.useLocalWorkingTree || entry.dirty || entry.requestedRef !== ref) continue;
    const value = entry.coverage[metric];
    if (!value || value.total <= 0) continue;
    const key = entry.appName.toLowerCase();
    let series = byApp.get(key);
    if (!series) {
      series = { appName: entry.appName, points: [] };
      byApp.set(key, series);
    }
    series.points.push({
      runId: entry.runId,
      recordedAt: entry.recordedAt,
      resolvedSha: entry.resolvedSha,
      covered: value.covered,
      total: value.total,
      tests: entry.tests?.total ?? null
    });
  }
  const all = [...byApp.values()];
  for (const series of all) series.points.sort((a, b) => time(a.recordedAt) - time(b.recordedAt));
  return all.sort((a, b) => a.appName.localeCompare(b.appName));
}

/** Index of the last point recorded at or before `at`, or -1. */
function indexAt(points: MovementPoint[], at: number): number {
  let found = -1;
  for (let index = 0; index < points.length; index += 1) {
    if (time(points[index]!.recordedAt) <= at) found = index;
    else break;
  }
  return found;
}

function causeOf(from: MovementPoint, deltaTotal: number, deltaCovered: number): MovementCause {
  if (Math.abs(deltaTotal) >= movementThresholds.sizeJumpMin && Math.abs(deltaTotal) / from.total >= movementThresholds.sizeJumpShare) {
    return "size-jump";
  }
  if (deltaTotal > 0) return deltaCovered >= 0 ? "untested-growth" : "growth-and-tests-lost";
  return "tests-lost";
}

/**
 * Compares an app's last measurement at or before `fromTime` with its last at
 * or before `toTime` (both epoch milliseconds). Null when the app had no
 * measurement by `toTime`.
 */
export function compareApp(series: MovementSeries, fromTime: number, toTime: number, notes: MovementNoteSpan[] = []): AppMovement | null {
  const toIndex = indexAt(series.points, toTime);
  if (toIndex === -1) return null;
  const to = series.points[toIndex]!;
  const fromIndex = indexAt(series.points, fromTime);
  const base = {
    appName: series.appName,
    to,
    toPercent: percent(to),
    explainedUncovered: 0,
    explained: false,
    slipFrom: null,
    slipTo: null
  };
  if (fromIndex === -1) {
    return { ...base, kind: "new", cause: null, from: null, fromPercent: null, deltaPoints: null, deltaTotal: null, deltaCovered: null, deltaUncovered: null };
  }

  const from = series.points[fromIndex]!;
  const fromPercent = percent(from);
  const deltaPoints = base.toPercent - fromPercent;
  const deltaTotal = to.total - from.total;
  const deltaCovered = to.covered - from.covered;
  const deltaUncovered = uncovered(to) - uncovered(from);

  // Each step between consecutive runs that added uncovered code, and how much of that a note explains.
  const spans = notes.filter((note) => sameApp(note.appName, series.appName));
  let explainedUncovered = 0;
  let slipFrom: MovementPoint | null = null;
  let slipTo: MovementPoint | null = null;
  for (let index = fromIndex; index < toIndex; index += 1) {
    const start = series.points[index]!;
    const end = series.points[index + 1]!;
    const growth = uncovered(end) - uncovered(start);
    if (growth <= 0) continue;
    slipFrom ??= start;
    slipTo = end;
    const covered = spans.some((note) => time(note.fromRecordedAt) <= time(start.recordedAt) && time(end.recordedAt) <= time(note.toRecordedAt));
    if (covered) explainedUncovered += growth;
  }

  let kind: MovementKind = "holding";
  if (deltaPoints <= -movementThresholds.minPoints) {
    kind = deltaUncovered >= movementThresholds.minUncovered ? "slipping" : "small-dip";
  } else if (deltaPoints >= movementThresholds.minPoints) {
    kind = "improving";
  }
  const slipping = kind === "slipping";

  return {
    ...base,
    kind,
    cause: slipping ? causeOf(from, deltaTotal, deltaCovered) : null,
    from,
    fromPercent,
    deltaPoints,
    deltaTotal,
    deltaCovered,
    deltaUncovered,
    explainedUncovered,
    explained: slipping && deltaUncovered - explainedUncovered < movementThresholds.minUncovered,
    slipFrom: slipping ? slipFrom : null,
    slipTo: slipping ? slipTo : null
  };
}

/** Every app's movement, unexplained slips first and largest first, then improving, holding and new. */
export function compareAll(series: MovementSeries[], fromTime: number, toTime: number, notes: MovementNoteSpan[] = []): AppMovement[] {
  const order: Record<MovementKind, number> = { slipping: 0, improving: 1, "small-dip": 2, holding: 3, new: 4 };
  return series
    .map((one) => compareApp(one, fromTime, toTime, notes))
    .filter((movement): movement is AppMovement => movement !== null)
    .sort(
      (a, b) =>
        order[a.kind] - order[b.kind] ||
        Number(a.explained) - Number(b.explained) ||
        // Size jumps last among slips: they usually mean what is counted changed.
        Number(a.cause === "size-jump") - Number(b.cause === "size-jump") ||
        (a.kind === "slipping" ? (b.deltaUncovered ?? 0) - (a.deltaUncovered ?? 0) : (a.deltaUncovered ?? 0) - (b.deltaUncovered ?? 0)) ||
        a.appName.localeCompare(b.appName)
    );
}

/** Weighted totals for a set of apps; only apps measured at both ends count toward the percentages. */
export function summarizeMovement(movements: AppMovement[]): MovementSummary {
  let fromCovered = 0;
  let fromTotal = 0;
  let toCovered = 0;
  let toTotal = 0;
  let apps = 0;
  let slipping = 0;
  let explained = 0;
  let improving = 0;
  let sizeJumps = 0;
  let addedUncovered = 0;
  for (const movement of movements) {
    if (movement.from) {
      apps += 1;
      fromCovered += movement.from.covered;
      fromTotal += movement.from.total;
      toCovered += movement.to.covered;
      toTotal += movement.to.total;
    }
    if (movement.kind === "improving") improving += 1;
    if (movement.kind !== "slipping") continue;
    if (movement.explained) {
      explained += 1;
    } else if (movement.cause === "size-jump") {
      sizeJumps += 1;
    } else {
      slipping += 1;
      addedUncovered += movement.deltaUncovered ?? 0;
    }
  }
  return {
    apps,
    fromPercent: fromTotal ? (fromCovered / fromTotal) * 100 : null,
    toPercent: toTotal ? (toCovered / toTotal) * 100 : null,
    slipping,
    explained,
    improving,
    sizeJumps,
    addedUncovered
  };
}

/** The latest measurement time across all apps, or null when there is none. */
export function latestMeasurement(series: MovementSeries[]): number | null {
  let latest: number | null = null;
  for (const one of series) {
    const last = one.points[one.points.length - 1];
    if (last && (latest === null || time(last.recordedAt) > latest)) latest = time(last.recordedAt);
  }
  return latest;
}

/** The run before the latest one, across all apps: the start of a "since the last run" comparison. */
export function previousRunTime(series: MovementSeries[]): number | null {
  const times = [...new Set(series.flatMap((one) => one.points.map((point) => time(point.recordedAt))))].sort((a, b) => a - b);
  return times.length > 1 ? times[times.length - 2]! : null;
}

/**
 * The two moments a window compares, in epoch milliseconds, ending at the
 * latest measurement. Null when nothing has been measured.
 */
export function movementWindowRange(series: MovementSeries[], window: MovementWindow): { from: number; to: number } | null {
  const to = latestMeasurement(series);
  if (to === null) return null;
  if (window === "run") return { from: previousRunTime(series) ?? to, to };
  if (window === "all") {
    return { from: Math.min(...series.flatMap((one) => one.points.map((point) => time(point.recordedAt)))), to };
  }
  return { from: to - Number.parseInt(window, 10) * 86_400_000, to };
}

function periodStart(at: number, granularity: MovementGranularity): Date {
  const date = new Date(at);
  if (granularity === "month") return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
  const monday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  return monday;
}

function nextPeriod(start: Date, granularity: MovementGranularity): Date {
  const next = new Date(start);
  if (granularity === "month") next.setUTCMonth(next.getUTCMonth() + 1);
  else next.setUTCDate(next.getUTCDate() + 7);
  return next;
}

/**
 * Calendar weeks (Monday start) or months, in UTC, from the first measurement
 * to the period holding the latest one.
 */
export function movementPeriods(series: MovementSeries[], granularity: MovementGranularity): MovementPeriod[] {
  const times = series.flatMap((one) => one.points.map((point) => time(point.recordedAt)));
  if (times.length === 0) return [];
  const last = Math.max(...times);
  const periods: MovementPeriod[] = [];
  for (let start = periodStart(Math.min(...times), granularity); start.getTime() <= last; start = nextPeriod(start, granularity)) {
    periods.push({ start: start.toISOString(), end: nextPeriod(start, granularity).toISOString() });
  }
  return periods;
}

/** Movement within one period: the last measurement before it starts against the last one inside it. */
export function comparePeriod(series: MovementSeries, period: MovementPeriod, notes: MovementNoteSpan[] = []): AppMovement | null {
  return compareApp(series, time(period.start) - 1, time(period.end) - 1, notes);
}
