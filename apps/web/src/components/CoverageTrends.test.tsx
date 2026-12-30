// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppGroup, CoverageHistoryEntry } from "@qa-buddy/shared";
import { CoverageTrends, formatSpan } from "./CoverageTrends";

function entry(runId: string, day: number, appName: string, lines: number, branches: number): CoverageHistoryEntry {
  return {
    runId,
    appName,
    requestedRef: "main",
    resolvedSha: "abcdef1234",
    useLocalWorkingTree: false,
    dirty: false,
    recordedAt: `2026-10-0${day}T12:00:00.000Z`,
    coverage: {
      lines: { covered: lines, total: 100, percent: lines },
      statements: null,
      functions: null,
      branches: { covered: branches, total: 100, percent: branches }
    },
    tests: { total: 10, passed: 10, failed: 0 }
  };
}

const groups: AppGroup[] = [
  { id: "g-fe", repositoryId: "repo-1", name: "Frontend", appNames: ["@acme/web"], createdAt: "", updatedAt: "" }
];

function renderTrends(entries: CoverageHistoryEntry[], goal: number | null = null, appDirectories?: Record<string, string>) {
  const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ entries }) }) as Response);
  vi.stubGlobal("fetch", fetchMock);
  render(<CoverageTrends repositoryId="repo-1" groups={groups} refreshKey="run-2" goal={goal} appDirectories={appDirectories} />);
  return { fetchMock, user: userEvent.setup() };
}

const headline = () => document.querySelector(".trend-summary strong")?.textContent;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("CoverageTrends", () => {
  const history = [
    entry("run-1", 1, "@acme/web", 50, 40),
    entry("run-1", 1, "@acme/api", 70, 60),
    entry("run-2", 2, "@acme/web", 60, 46)
  ];

  it("defaults to the weighted branch total across all apps", async () => {
    const { fetchMock } = renderTrends(history);
    expect(fetchMock).toHaveBeenCalledWith("/api/repositories/repo-1/coverage/history", expect.anything());
    await waitFor(() => expect(headline()).toBe("53.0%"));
    expect(screen.getByText("+3 pts since Oct 1")).toBeTruthy();
    expect(screen.getByText("No change since Oct 1")).toBeTruthy();
    expect(screen.getByText("1 day")).toBeTruthy();
    expect(screen.getByText(/Oct 1 – Oct 2.* · 2 runs/)).toBeTruthy();
    expect(screen.getByRole("tab", { name: "All" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("button", { name: "Branches" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("switches metric and scopes to a saved group", async () => {
    const { user } = renderTrends(history);
    await waitFor(() => expect(headline()).toBe("53.0%"));

    await user.click(screen.getByRole("button", { name: "Lines" }));
    expect(headline()).toBe("65.0%");

    await user.click(screen.getByRole("tab", { name: "Frontend" }));
    expect(screen.getByText("Lines · Frontend")).toBeTruthy();
    expect(headline()).toBe("60.0%");
    const legend = screen.getByLabelText("Chart legend");
    expect(within(legend).queryByRole("button", { name: "api" })).toBeNull();
    expect(within(legend).getByRole("button", { name: "web" })).toBeTruthy();
  });

  it("falls back to gray lines with a focusable legend past eight apps", async () => {
    const many = Array.from({ length: 9 }, (_, index) => entry("run-1", 1, `@acme/app-${index}`, 50, 50));
    const { user } = renderTrends(many);
    await waitFor(() => expect(headline()).toBe("50.0%"));

    const lines = document.querySelectorAll(".trend-line-muted");
    expect(lines).toHaveLength(9);
    await user.click(screen.getByRole("button", { name: "app-3" }));
    expect(screen.getByRole("button", { name: "app-3" }).getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(document.querySelector(".trend-line-focused")).not.toBeNull());
  });

  it("explains an empty group", async () => {
    const { user } = renderTrends([entry("run-1", 1, "@acme/api", 70, 60)]);
    await waitFor(() => expect(headline()).toBe("60.0%"));
    await user.click(screen.getByRole("tab", { name: "Frontend" }));
    expect(screen.getByText("No completed runs have reported coverage for Frontend yet.")).toBeTruthy();
  });

  it("rounds the time span to the unit a reader would use", () => {
    const from = "2026-01-01T00:00:00.000Z";
    const after = (days: number) => new Date(Date.parse(from) + days * 86_400_000).toISOString();
    expect(formatSpan(from, after(0.5))).toBe("Under a day");
    expect(formatSpan(from, after(1))).toBe("1 day");
    expect(formatSpan(from, after(21))).toBe("3 weeks");
    expect(formatSpan(from, after(75))).toBe("2 months");
    expect(formatSpan(from, after(365))).toBe("12 months");
    expect(formatSpan(from, after(600))).toBe("1.6 years");
  });

  it("narrows to a time range and summarises movers, uncovered counts and pass rate", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-13T12:00:00.000Z"));
    try {
      const older = { ...entry("run-0", 1, "@acme/web", 20, 10), recordedAt: "2026-08-01T12:00:00.000Z" };
      const failing = { ...entry("run-2", 2, "@acme/web", 60, 46), tests: { total: 10, passed: 9, failed: 1 } };
      const { user } = renderTrends([older, history[0]!, history[1]!, failing]);
      await waitFor(() => expect(headline()).toBe("53.0%"));
      expect(screen.getByText(/Aug 1 – Oct 2/)).toBeTruthy();

      await user.click(screen.getByRole("button", { name: "30 days" }));
      expect(screen.getByText("1 day")).toBeTruthy();
      expect(screen.getByText("+3 pts since Oct 1")).toBeTruthy();
      expect(screen.getByText("−6 since Oct 1 · codebase unchanged")).toBeTruthy();
      expect(screen.getByText("96.6%")).toBeTruthy();
      expect(screen.getByText("1 of 2 runs had failures")).toBeTruthy();
      const improved = screen.getByText("Most improved").parentElement!;
      expect(within(improved).getByText("web")).toBeTruthy();
      expect(within(improved).getByText("+6 pts")).toBeTruthy();
      expect(screen.getByText("No app declined in this range")).toBeTruthy();

      await user.click(screen.getByRole("button", { name: "Max" }));
      expect(screen.queryByText(/Uncovered/)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("draws the repository goal on every tab and says how far away it is", async () => {
    const { user } = renderTrends(history, 70);
    await waitFor(() => expect(headline()).toBe("53.0%"));
    expect(screen.getByText("17 pts to 70% goal")).toBeTruthy();
    expect(document.querySelector(".trend-goal text")?.textContent).toBe("Goal 70%");

    await user.click(screen.getByRole("tab", { name: "Frontend" }));
    expect(document.querySelector(".trend-goal")).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "Max" }));
    expect(screen.getByText("10 pts to 70% goal")).toBeTruthy();
  });

  it("omits the goal line when no goal is set", async () => {
    renderTrends(history);
    await waitFor(() => expect(headline()).toBe("53.0%"));
    expect(document.querySelector(".trend-goal")).toBeNull();
    expect(screen.queryByText(/goal/)).toBeNull();
  });

  it("downloads the current view as an SVG file", async () => {
    const createObjectURL = vi.fn(() => "blob:trend");
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const { user } = renderTrends(history, 70);
    await waitFor(() => expect(headline()).toBe("53.0%"));
    await user.click(screen.getByRole("tab", { name: "Frontend" }));

    await user.click(screen.getByRole("button", { name: "SVG" }));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    const blob = (createObjectURL.mock.calls[0] as unknown as [Blob])[0];
    expect(blob.type).toContain("image/svg+xml");
    expect(await blob.text()).toContain("Branches · Frontend · All history");
    expect((click.mock.contexts[0] as HTMLAnchorElement).download).toMatch(/^repository-branches-frontend-all-history-\d{4}-\d{2}-\d{2}\.svg$/);
    click.mockRestore();
  });
  it("downloads a summary of every group and app for the selected range as CSV", async () => {
    const createObjectURL = vi.fn(() => "blob:summary");
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const { user } = renderTrends(history, null, { "@acme/web": "apps/web", "@acme/api": "apps/api" });
    await waitFor(() => expect(headline()).toBe("53.0%"));
    // The open tab and metric do not narrow the summary.
    await user.click(screen.getByRole("tab", { name: "Frontend" }));
    await user.click(screen.getByRole("button", { name: "Lines" }));

    const summary = screen.getByRole("group", { name: "Download summary" });
    await user.click(within(summary).getByRole("button", { name: "CSV" }));
    const blob = (createObjectURL.mock.calls[0] as unknown as [Blob])[0];
    expect(blob.type).toContain("text/csv");
    const rows = (await blob.text()).replace(/^\uFEFF/, "").split("\r\n");
    expect(rows[0]).toMatch(/^App\/Area,Branches \(%\),Branches change since 2026-10-01 \(pts\),Functions/);
    expect(rows.slice(1, 5)).toEqual([
      "All apps,53,3,,,65,5,,",
      "Frontend (group),46,6,,,60,10,,",
      // api did not run again; carried forward, it shows no change rather than a blank.
      "apps/api,60,0,,,70,0,,",
      "apps/web,46,6,,,60,10,,"
    ]);
    expect((click.mock.contexts[0] as HTMLAnchorElement).download).toMatch(/^repository-coverage-summary-all-history-\d{4}-\d{2}-\d{2}\.csv$/);
    click.mockRestore();
  });

  it("downloads the summary as JSON with the range and goal", async () => {
    const createObjectURL = vi.fn(() => "blob:summary");
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const { user } = renderTrends(history, 70);
    await waitFor(() => expect(headline()).toBe("53.0%"));

    await user.click(within(screen.getByRole("group", { name: "Download summary" })).getByRole("button", { name: "JSON" }));
    const data = JSON.parse(await ((createObjectURL.mock.calls[0] as unknown as [Blob])[0]).text());
    expect(data).toMatchObject({ range: "All history", goal: 70, since: "2026-10-01T12:00:00.000Z", until: "2026-10-02T12:00:00.000Z" });
    expect(data.about.title).toBe("How to read this");
    expect(data.about.blocks).toContainEqual({ kind: "list", items: [{ term: "Frontend", text: "web" }] });
    expect(data.rows[0]).toEqual({
      kind: "all",
      name: "All apps",
      label: "All apps",
      metrics: {
        branches: { percent: 53, change: 3 },
        functions: { percent: null, change: null },
        lines: { percent: 65, change: 5 },
        statements: { percent: null, change: null }
      }
    });
    click.mockRestore();
  });
});
