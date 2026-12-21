// @vitest-environment jsdom

import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { CoverageHistoryEntry, CoverageNote } from "@qa-buddy/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { MovementPage } from "./MovementPage";

const repositoryId = "repository-1";

function entry(runId: string, recordedAt: string, appName: string, covered: number, total: number): CoverageHistoryEntry {
  const lines = { covered, total, percent: (covered / total) * 100 };
  return {
    runId,
    appName,
    requestedRef: "main",
    resolvedSha: `sha-${runId}`,
    useLocalWorkingTree: false,
    dirty: false,
    recordedAt,
    coverage: { lines, statements: null, functions: null, branches: null },
    tests: { total: 10, passed: 10, failed: 0 }
  };
}

// The week of Nov 23 sets the baseline; in the week of Nov 30, web grows by 60 lines with no tests.
const history = [
  entry("r1", "2026-11-25T12:00:00.000Z", "web", 80, 100),
  entry("r1", "2026-11-25T12:00:00.000Z", "@scope/api", 50, 100),
  entry("r2", "2026-12-03T12:00:00.000Z", "web", 80, 160),
  entry("r2", "2026-12-03T12:00:00.000Z", "@scope/api", 60, 100),
  { ...entry("local", "2026-12-04T12:00:00.000Z", "web", 0, 160), useLocalWorkingTree: true }
];

const repository = {
  id: repositoryId,
  name: "Platform",
  githubUrl: "https://github.com/example/platform.git",
  defaultRef: "main",
  ticketUrlTemplate: "https://tickets.example/browse/{key}",
  runs: [],
  selectableApps: [],
  appGroups: [
    { id: "g1", repositoryId, name: "Frontend", appNames: ["web"], createdAt: "", updatedAt: "" },
    { id: "g2", repositoryId, name: "Backend", appNames: ["@scope/api"], createdAt: "", updatedAt: "" }
  ]
};

const fileBreakdown = {
  available: true,
  historyStart: "2026-11-25T12:00:00.000Z",
  from: { runId: "r1", resolvedSha: "sha-r1", capturedAt: "2026-11-25T12:00:00.000Z" },
  to: { runId: "r2", resolvedSha: "sha-r2", capturedAt: "2026-12-03T12:00:00.000Z" },
  newFiles: 6,
  removedFiles: 0,
  deltaTotal: 60,
  deltaUncovered: 60,
  bulkFolder: { folder: "apps/web/src/generated", newFiles: 6, removedFiles: 0, deltaTotal: 60 },
  files: [{ path: "apps/web/src/generated/client.ts", kind: "new", before: null, after: { covered: 0, total: 60 }, deltaTotal: 60, deltaCovered: 0, deltaUncovered: 60 }]
};

const commitBreakdown = {
  fromSha: "sha-r1",
  toSha: "sha-r2",
  appDirectory: "apps/web",
  complete: false,
  fileHistory: true,
  totalCommits: 3,
  commits: [
    {
      sha: "abcdef1234567890",
      subject: "[WEB-9] Add export (#41)",
      committedAt: "2026-12-02T12:00:00.000Z",
      pullRequest: 41,
      ticketKeys: ["WEB-9"],
      touchedFiles: 2,
      filesGainingUncovered: [{ path: "apps/web/src/generated/client.ts", deltaUncovered: 60 }],
      uncoveredInTouchedFiles: 60,
      configFiles: ["apps/web/vitest.config.ts"],
      filesUnknown: false
    }
  ]
};

function renderPage(initialNotes: CoverageNote[] = []) {
  let notes = initialNotes;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    let body: unknown;
    if (url.endsWith("/coverage/history")) body = { entries: history };
    else if (url.includes("/coverage/movement/files")) body = fileBreakdown;
    else if (url.includes("/coverage/movement/commits")) body = commitBreakdown;
    else if (url.endsWith("/coverage/notes") && init?.method === "POST") {
      const sent = JSON.parse(String(init.body)) as { appName: string; fromRunId: string; toRunId: string; note: string };
      const note: CoverageNote = {
        id: "n1",
        repositoryId,
        appName: sent.appName,
        fromRunId: sent.fromRunId,
        fromSha: null,
        fromRecordedAt: history.find((one) => one.runId === sent.fromRunId)!.recordedAt,
        toRunId: sent.toRunId,
        toSha: null,
        toRecordedAt: history.find((one) => one.runId === sent.toRunId)!.recordedAt,
        note: sent.note,
        author: null,
        createdAt: ""
      };
      notes = [note];
      return { ok: true, status: 201, json: async () => ({ note }) } as Response;
    } else if (url.endsWith("/coverage/notes")) body = { notes };
    else body = { repository };
    return { ok: true, status: 200, json: async () => body } as Response;
  });
  vi.stubGlobal("fetch", fetchMock);
  render(
    <MemoryRouter initialEntries={[`/repositories/${repositoryId}/movement`]}>
      <Routes>
        <Route path="/repositories/:repositoryId/movement" element={<MovementPage />} />
      </Routes>
    </MemoryRouter>
  );
  return { user: userEvent.setup(), fetchMock };
}

const headline = () => screen.getByRole("heading", { level: 1 }).textContent;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("coverage movement page", () => {
  it("leads with what slipped, measured in uncovered lines, and explains the likely cause", async () => {
    renderPage();
    await screen.findByText("Untested growth");

    expect(headline()).toBe("1 app slipped in the last 7 days, adding 60 uncovered lines");
    const row = screen.getByText("Untested growth").closest("li")!;
    expect(row.textContent).toContain("+60 lines, 0% of them covered.");
    expect(row.textContent).toContain("80.0% → 50.0%");
    // The improving app stays out of the way until asked for.
    expect(within(screen.getByRole("list")).getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByText("1 improving")).toBeTruthy();
  });

  it("narrows everything to an app group", async () => {
    const { user } = renderPage();
    await screen.findByText("Untested growth");

    const backend = screen.getByRole("button", { name: /^Backend/ });
    expect(backend.textContent).toContain("None slipping");
    await user.click(backend);

    expect(headline()).toBe("Nothing in Backend slipped in the last 7 days");
    expect(screen.queryByText("Untested growth")).toBeNull();
  });

  it("saves an explanation against the runs where the drop happened and stops counting it", async () => {
    const { user, fetchMock } = renderPage();
    await user.click(await screen.findByRole("button", { name: "Explain this drop" }));
    await user.type(screen.getByRole("textbox", { name: "Why web dropped" }), "Export added without tests, IDP-42");
    await user.click(screen.getByRole("button", { name: "Save" }));

    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(JSON.parse(String(post[1]!.body))).toEqual({ appName: "web", fromRunId: "r1", toRunId: "r2", note: "Export added without tests, IDP-42" });

    await within(screen.getByRole("list")).findByText("Explained");
    expect(headline()).toBe("Nothing slipped in the last 7 days");
    expect(screen.getByRole("link", { name: "IDP-42" }).getAttribute("href")).toBe("https://tickets.example/browse/IDP-42");
  });

  it("breaks a slip down by file for the runs being compared", async () => {
    const { user, fetchMock } = renderPage();
    await user.click(await screen.findByRole("button", { name: "Show files" }));

    const request = fetchMock.mock.calls.map(([url]) => String(url)).find((url) => url.includes("/coverage/movement/files"))!;
    expect(new URL(request, "http://localhost").searchParams.toString()).toBe("app=web&from=r1&to=r2&metric=lines");
    expect((await screen.findByText("apps/web/src/generated/client.ts")).closest("tr")?.textContent).toContain("New file—0 of 60+60");
    expect(screen.getByText(/Most of the size change is 6 new files/).textContent).toContain("apps/web/src/generated");
  });

  it("lists the commits behind a slip with links to the PR, commit and ticket", async () => {
    const { user } = renderPage();
    await user.click(await screen.findByRole("button", { name: "Show commits" }));

    const item = (await screen.findByText("[WEB-9] Add export (#41)")).closest("li")!;
    expect(within(item).getByRole("link", { name: "PR #41" }).getAttribute("href")).toBe("https://github.com/example/platform/pull/41");
    expect(within(item).getByRole("link", { name: "abcdef12" }).getAttribute("href")).toBe("https://github.com/example/platform/commit/abcdef1234567890");
    expect(within(item).getByRole("link", { name: "WEB-9" }).getAttribute("href")).toBe("https://tickets.example/browse/WEB-9");
    expect(item.textContent).toContain("Changed test config");
    expect(item.textContent).toContain("Touched 1 file that gained 60 uncovered lines");
    expect(screen.getByText(/1 of 3 commits in this span touched apps\/web/).textContent).toContain("may be partial");
  });

  it("loads a week from the heatmap into the comparison", async () => {
    const { user } = renderPage();
    await screen.findByText("Untested growth");

    const heat = within(screen.getByRole("group", { name: "web" }));
    await user.click(heat.getByRole("button", { name: /^web, the week of Nov 30: 80\.0% → 50\.0%/ }));

    expect(headline()).toBe("1 app slipped in the week of Nov 30, adding 60 uncovered lines");
    await user.click(screen.getByRole("button", { name: "Clear the week of Nov 30" }));
    expect(headline()).toBe("1 app slipped in the last 7 days, adding 60 uncovered lines");
  });
});
