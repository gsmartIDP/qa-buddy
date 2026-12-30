/**
 * Every API endpoint, served at `GET /api` so scripts and agents can discover
 * the API in one call. A test keeps this list in step with the registered
 * routes, so add an entry whenever a route is added.
 */
export interface ApiEndpoint {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  summary: string;
  /** Query parameters, when the endpoint takes any. */
  query?: Record<string, string>;
}

export const apiEndpoints: ApiEndpoint[] = [
  { method: "GET", path: "/api", summary: "This list of endpoints." },
  { method: "GET", path: "/api/health", summary: "Liveness check." },
  {
    method: "GET",
    path: "/api/worker-restart",
    summary: "Docker dev mode: a worker restart held because worker code changed during a run (pending, or null), and the runs and slice builds in progress."
  },
  {
    method: "POST",
    path: "/api/worker-restart",
    summary: 'Decide a held worker restart. Body: { decision: "now" | "after-run" }. "now" ends in-progress runs as interrupted.'
  },

  { method: "GET", path: "/api/repositories", summary: "All repositories with their latest and latest completed runs. Every :repositoryId below also accepts the repository name (case-insensitive; 409 with the ids when several share it)." },
  { method: "POST", path: "/api/repositories", summary: "Create a repository configuration." },
  { method: "GET", path: "/api/repositories/:repositoryId", summary: "One repository with retained runs, selectable apps, and app groups." },
  { method: "PATCH", path: "/api/repositories/:repositoryId", summary: "Update a repository configuration." },
  { method: "DELETE", path: "/api/repositories/:repositoryId", summary: "Delete a repository and everything recorded for it." },

  { method: "POST", path: "/api/repositories/:repositoryId/runs", summary: "Queue a run. Body: { ref?, apps?, useLocalWorkingTree?, unitTests? (default true), endpointSuites? (default false) }. Endpoint suites start a disposable MySQL database through the repository's container test runner." },
  { method: "GET", path: "/api/repositories/:repositoryId/runs", summary: "Retained runs for one repository." },
  { method: "GET", path: "/api/runs/:runId", summary: "One run with per-app status, coverage, and test results." },
  { method: "POST", path: "/api/runs/:runId/cancel", summary: "Stop a queued or running run." },
  { method: "GET", path: "/api/runs/:runId/log", summary: "A run's log as text." },
  { method: "GET", path: "/api/runs/:runId/events", summary: "Server-sent events streaming a run's log." },

  { method: "GET", path: "/api/repositories/:repositoryId/app-groups", summary: "Saved app groups." },
  { method: "POST", path: "/api/repositories/:repositoryId/app-groups", summary: "Save an app group. Body: { name, appNames }." },
  { method: "PUT", path: "/api/repositories/:repositoryId/app-groups/order", summary: "Reorder app groups. Body: { groupIds }." },
  { method: "PATCH", path: "/api/app-groups/:groupId", summary: "Rename an app group or replace its apps." },
  { method: "DELETE", path: "/api/app-groups/:groupId", summary: "Delete an app group." },

  { method: "GET", path: "/api/repositories/:repositoryId/coverage", summary: "Current per-app coverage snapshots." },
  {
    method: "GET",
    path: "/api/repositories/:repositoryId/known-bugs",
    summary: "Per-app known-bug tests (it.fails, it.failing, Playwright test.fail) from each app's latest run of a GitHub ref: file, line, ticket keys, and whether the bug still fails as expected or now passes."
  },
  { method: "GET", path: "/api/repositories/:repositoryId/coverage/history", summary: "Per-app coverage and test counts for every completed run." },
  {
    method: "GET",
    path: "/api/repositories/:repositoryId/coverage/movement",
    summary:
      "Which apps lost coverage over a period, from runs of the default ref only: per app the change in percentage points and in uncovered units, the likely cause (untested-growth, growth-and-tests-lost, tests-lost, size-jump) and whether saved notes explain it, plus totals per app group. Slipping means down at least 0.1 points with at least 5 more uncovered units; summary.sizeJumps counts unexplained size jumps apart from summary.slipping and summary.addedUncovered.",
    query: {
      window: "run (since the previous run) | 7d (default) | 30d | 90d | all",
      metric: "lines (default) | statements | functions | branches",
      group: "Only apps in this app group, by name"
    }
  },
  {
    method: "GET",
    path: "/api/repositories/:repositoryId/coverage/movement/files",
    summary:
      "One app's coverage change between two runs, file by file: new, removed, grew (untested growth), lost-coverage, improved or changed, most new uncovered code first. bulkFolder names a folder whose added or removed files carry at least half the size change, usually a sign that what is counted changed. available is false when per-file history (kept from default-ref runs; every run for 90 days, then weekly) does not reach a run.",
    query: {
      app: "App name",
      from: "Earlier run id, such as from.runId from the movement endpoint",
      to: "Later run id",
      metric: "lines (default) | statements | functions | branches"
    }
  },
  {
    method: "GET",
    path: "/api/repositories/:repositoryId/coverage/movement/commits",
    summary:
      "The commits between two runs of one app that touched it, with PR numbers and ticket keys from their subjects, the touched files that gained uncovered code, and any test or coverage config they changed (a likely measurement change). Commits come from GitHub, fetched by the worker after each default-ref run; complete is false while older ranges are still being fetched. Files that gained uncovered code need per-file history (fileHistory).",
    query: {
      app: "App name",
      from: "Earlier run id",
      to: "Later run id",
      metric: "lines (default) | statements | functions | branches"
    }
  },
  { method: "GET", path: "/api/repositories/:repositoryId/coverage/notes", summary: "Saved explanations of coverage drops, newest first." },
  {
    method: "POST",
    path: "/api/repositories/:repositoryId/coverage/notes",
    summary: "Explain a coverage drop. Body: { appName, fromRunId, toRunId, note }, where the runs bound the drop (slipFrom and slipTo from the movement endpoint)."
  },
  { method: "DELETE", path: "/api/coverage-notes/:noteId", summary: "Delete a coverage note." },
  {
    method: "GET",
    path: "/api/repositories/:repositoryId/coverage/files",
    summary: "Per-file coverage from the snapshots, weakest first, paged (at most 1000 per page).",
    query: {
      app: "App name, as shown in snapshots",
      slice: "Slice name",
      metric: "lines | statements | functions | branches (ranking metric, default lines)",
      maxPercent: "Only files at or below this percent",
      search: "Path fragment",
      limit: "Page size, 1-1000",
      offset: "Rows to skip"
    }
  },
  {
    method: "GET",
    path: "/api/repositories/:repositoryId/coverage/files/export",
    summary: "Every matching file, unpaged, with the slices that include it and its gaps (uncovered lines, functions, branches).",
    query: {
      format: "csv (default) | json",
      app: "App name",
      slice: "Slice name",
      metric: "Ranking metric",
      maxPercent: "Only files at or below this percent",
      search: "Path fragment"
    }
  },
  {
    method: "GET",
    path: "/api/repositories/:repositoryId/coverage/file",
    summary: "One file's coverage and gaps (uncovered line ranges, never-called functions, partly taken branches), plus the slices that include it: which frontends are affected if it changes, and the slice endpoints handled in it.",
    query: { path: "Repository-relative file path, for example apps/api/src/users/users.service.ts" }
  },

  { method: "GET", path: "/api/repositories/:repositoryId/slices", summary: "Slice recipe, recent slice builds, and every slice with current coverage per backend." },
  { method: "PUT", path: "/api/repositories/:repositoryId/slices/config", summary: "Save the slice recipe. Body: { backends: [...], frontendDirectories }." },
  { method: "POST", path: "/api/repositories/:repositoryId/slices/builds", summary: "Queue a slice build. Body: { ref?, useLocalWorkingTree? }." },
  { method: "GET", path: "/api/repositories/:repositoryId/slices/history", summary: "Slice trend points, shaped like coverage history with the slice name as appName." },
  { method: "GET", path: "/api/repositories/:repositoryId/slices/:sliceName", summary: "One slice: per-backend coverage, every endpoint the frontend calls, and requests that matched no route." },
  { method: "GET", path: "/api/slice-builds/:buildId/log", summary: "A slice build's log as text." }
];
