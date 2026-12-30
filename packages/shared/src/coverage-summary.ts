import { buildCoverageTrend, sliceTrend, type CoverageTrend } from "./coverage-trends.js";
import type { CoverageHistoryEntry, CoverageMetricName } from "./types.js";

/** Column order of the summary, matching the trend chart's metric buttons. */
export const summaryMetricOrder: CoverageMetricName[] = ["branches", "functions", "lines", "statements"];

export type CoverageSummaryRowKind = "all" | "group" | "app" | "slice";

export interface CoverageSummaryCell {
  /** Latest value, as the trend chart's last point shows it. */
  percent: number | null;
  /** Percentage points since the first run in the range; null with nothing to compare. */
  change: number | null;
}

export interface CoverageSummaryRow {
  kind: CoverageSummaryRowKind;
  /** The app or slice name coverage history records (for apps, the package name). */
  name: string;
  /** What the export shows: an app's workspace folder when known, otherwise its name. */
  label: string;
  /** Groups only: the labels of the apps the group combines. */
  members?: string[];
  metrics: Record<CoverageMetricName, CoverageSummaryCell>;
}

/** Where coverage stands at the end of a trend range, and how far each row moved within it. */
export interface CoverageSummaryTable {
  /** First and last run in the range; null when the range has no runs. */
  since: string | null;
  until: string | null;
  rows: CoverageSummaryRow[];
}

const round = (value: number) => Math.round(value * 10) / 10;

function cell(values: Array<number | null>): CoverageSummaryCell {
  const first = values.findIndex((value) => value !== null);
  let last = values.length - 1;
  while (last >= 0 && values[last] === null) last -= 1;
  if (first === -1) return { percent: null, change: null };
  const percent = values[last]!;
  return { percent, change: last > first ? round(percent - values[first]!) : null };
}

function trendFor(entries: CoverageHistoryEntry[], metric: CoverageMetricName, since: string | null, appNames: string[] | null = null): CoverageTrend {
  // Built from the full history, then cut, so values at the range start carry forward correctly.
  return sliceTrend(buildCoverageTrend(entries, metric, appNames), since);
}

/**
 * One row per scope with every metric's latest value and its change since the
 * range start, computed the way the trend chart computes them. Slices overlap,
 * so they get no combined row; pass `itemKind: "slice"` and no groups.
 * Package names mix scopes and sometimes differ from the folder (`pdf` is
 * `apps/rpm-pdf`), so `appDirectories` maps each app to its workspace folder
 * for a consistent label.
 */
export function buildCoverageSummaryTable(
  entries: CoverageHistoryEntry[],
  options: { since: string | null; groups?: Array<{ name: string; appNames: string[] }>; includeAll?: boolean; itemKind?: "app" | "slice"; appDirectories?: Record<string, string> }
): CoverageSummaryTable {
  const { since, groups = [], includeAll = true, itemKind = "app", appDirectories = {} } = options;
  const directories = new Map(Object.entries(appDirectories).map(([name, directory]) => [name.toLowerCase(), directory]));
  const labelFor = (name: string) => directories.get(name.toLowerCase()) ?? name;
  const trends = Object.fromEntries(summaryMetricOrder.map((metric) => [metric, trendFor(entries, metric, since)])) as Record<CoverageMetricName, CoverageTrend>;
  const points = trends.branches.points;
  const metricsFor = (pick: (metric: CoverageMetricName) => Array<number | null>) =>
    Object.fromEntries(summaryMetricOrder.map((metric) => [metric, cell(pick(metric))])) as Record<CoverageMetricName, CoverageSummaryCell>;
  const totals = (trend: CoverageTrend) => trend.points.map((point) => point.total?.percent ?? null);

  const rows: CoverageSummaryRow[] = [];
  if (includeAll && points.length) rows.push({ kind: "all", name: "All apps", label: "All apps", metrics: metricsFor((metric) => totals(trends[metric])) });
  for (const group of groups) {
    const scoped = Object.fromEntries(summaryMetricOrder.map((metric) => [metric, trendFor(entries, metric, since, group.appNames)])) as Record<CoverageMetricName, CoverageTrend>;
    if (scoped.branches.points.length) rows.push({ kind: "group", name: group.name, label: `${group.name} (group)`, members: group.appNames.map(labelFor), metrics: metricsFor((metric) => totals(scoped[metric])) });
  }
  const names = [...new Set(summaryMetricOrder.flatMap((metric) => trends[metric].apps.map((app) => app.appName)))];
  // By label, so apps sort by folder rather than by package scope.
  const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" });
  names.sort((a, b) => byName(labelFor(a), labelFor(b)) || byName(a, b));
  for (const name of names) {
    rows.push({
      kind: itemKind,
      name,
      label: labelFor(name),
      metrics: metricsFor((metric) => trends[metric].apps.find((app) => app.appName === name)?.values ?? [])
    });
  }
  return { since: points[0]?.recordedAt ?? null, until: points[points.length - 1]?.recordedAt ?? null, rows };
}

export type SummaryAboutBlock =
  | { kind: "text"; text: string }
  | { kind: "list"; items: Array<{ term: string; text: string }> };

/** Plain-language notes for someone reading an exported summary without QA Buddy. */
export interface SummaryAbout {
  title: string;
  blocks: SummaryAboutBlock[];
}

/** Dates in exports carry the year: they are read long after they are made. */
export function exportDate(value: string): string {
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(new Date(value));
}

const shortLabel = (label: string) => label.slice(label.lastIndexOf("/") + 1) || label;

/**
 * Explains what the summary's numbers and rows mean. Written for a reader with
 * little context: what coverage measures, what each kind of row combines, and
 * what coverage cannot tell them.
 */
export function describeCoverageSummary(table: CoverageSummaryTable, options: { goal: number | null }): SummaryAbout {
  const blocks: SummaryAboutBlock[] = [];
  const goalNote = options.goal === null ? [] : [`Gray values are below the ${options.goal}% goal.`];
  if (table.rows.some((row) => row.kind === "slice")) {
    blocks.push(
      {
        kind: "text",
        text: "Each slice is the backend code that one frontend app depends on: the API endpoints it calls and the code behind them, including shared code such as auth and data access. The numbers are how much of that backend code the backend unit tests run, measured four ways: branches, functions, lines, and statements."
      },
      {
        kind: "text",
        text: "A low slice means the API that the app relies on is thinly tested, even when overall backend coverage looks healthy. Slices overlap, since shared code counts in every slice that uses it, so they can't be added up."
      }
    );
    if (goalNote.length) blocks.push({ kind: "text", text: goalNote[0]! });
    return { title: "How to read this", blocks };
  }

  blocks.push(
    { kind: "text", text: "Test coverage is the share of code that the automated unit tests run. Each column measures it a different way:" },
    {
      kind: "list",
      items: [
        { term: "Branches", text: "decision paths taken, such as both sides of an if/else. The strictest measure and usually the lowest." },
        { term: "Functions", text: "functions called at least once." },
        { term: "Lines and Statements", text: "code run at least once. These two are usually close." }
      ]
    }
  );
  if (table.since) {
    blocks.push({
      kind: "text",
      text: `The small number beside each value is the change since ${exportDate(table.since)}, in percentage points: +2.0 means 70% became 72%.`
    });
  }
  const groups = table.rows.filter((row) => row.kind === "group");
  blocks.push({
    kind: "text",
    text: `All apps treats every app and shared library as one codebase, so a large app moves it more than a small one.${groups.length ? " Groups are combined the same way:" : ""}`
  });
  if (groups.length) {
    blocks.push({ kind: "list", items: groups.map((row) => ({ term: row.name, text: (row.members ?? []).map(shortLabel).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" })).join(", ") })) });
  }
  blocks.push({
    kind: "text",
    text: ["Every other row is one app or library in the repository.", ...goalNote, "Coverage shows which code the tests run, not how thoroughly they check it."].join(" ")
  });
  return { title: "How to read this", blocks };
}

type CsvValue = string | number | boolean | null | undefined;

function csvCell(value: CsvValue): string {
  if (value === null || value === undefined) return "";
  const text = String(value);
  // Semicolons and tabs are quoted too: some spreadsheet apps split on them.
  return /[",;\t\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function toCsv(rows: CsvValue[][]): string {
  return rows.map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

const metricTitle: Record<CoverageMetricName, string> = { branches: "Branches", functions: "Functions", lines: "Lines", statements: "Statements" };

/** Spreadsheet form: one row per scope, each metric's percent followed by its change. */
export function coverageSummaryCsv(table: CoverageSummaryTable): string {
  const sinceDate = table.since?.slice(0, 10);
  const header = [
    "App/Area",
    ...summaryMetricOrder.flatMap((metric) => [
      `${metricTitle[metric]} (%)`,
      `${metricTitle[metric]} change${sinceDate ? ` since ${sinceDate}` : ""} (pts)`
    ])
  ];
  return toCsv([
    header,
    ...table.rows.map((row) => [
      row.label,
      ...summaryMetricOrder.flatMap((metric) => [row.metrics[metric].percent, row.metrics[metric].change])
    ])
  ]);
}
