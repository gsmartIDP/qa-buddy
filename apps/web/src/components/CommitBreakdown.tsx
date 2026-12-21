import { useState } from "react";
import type { CommitAttribution, CoverageMetricName } from "@qa-buddy/shared";
import { api } from "../api";

interface CommitMovementResponse {
  fromSha: string | null;
  toSha: string | null;
  appDirectory: string;
  complete: boolean;
  fileHistory: boolean;
  totalCommits: number;
  commits: CommitAttribution[];
}

const date = (value: string) => new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(new Date(value));

/** The commits between two runs that touched an app, loaded when first opened. */
export function CommitBreakdown({
  repositoryId,
  githubUrl,
  ticketUrlTemplate,
  appName,
  fromRunId,
  toRunId,
  metric
}: {
  repositoryId: string;
  githubUrl: string;
  ticketUrlTemplate: string | null;
  appName: string;
  fromRunId: string;
  toRunId: string;
  metric: CoverageMetricName;
}) {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<{ key: string; data: CommitMovementResponse } | null>(null);
  const [error, setError] = useState("");
  const key = `${fromRunId}:${toRunId}:${metric}`;
  const data = result?.key === key ? result.data : null;
  const web = githubUrl.replace(/\.git$/, "").replace(/\/$/, "");

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (!next || data) return;
    setError("");
    const query = new URLSearchParams({ app: appName, from: fromRunId, to: toRunId, metric });
    api<CommitMovementResponse>(`/api/repositories/${repositoryId}/coverage/movement/commits?${query}`)
      .then((response) => setResult({ key, data: response }))
      .catch((caught: Error) => setError(caught.message));
  };

  return (
    <div className="file-breakdown">
      <button type="button" className="text-button" aria-expanded={open} onClick={toggle}>
        {open ? "Hide commits" : "Show commits"}
      </button>
      {open && (
        <div className="file-breakdown-body">
          {error && <p className="inline-error" role="alert">{error}</p>}
          {!data && !error && <p className="muted">Loading commits…</p>}
          {data && (
            <>
              <p className="muted">
                {data.commits.length
                  ? `${data.commits.length} of ${data.totalCommits} commits in this span touched ${data.appDirectory ? data.appDirectory : "this app"}`
                  : data.totalCommits
                    ? `None of the ${data.totalCommits} commits in this span touched ${data.appDirectory || "this app"}`
                    : "No commits found for this span yet"}
                {data.commits.length > 0 && !data.fileHistory && ". Per-file history doesn't cover these runs, so commits can't be matched to the files that gained untested code"}
                .
                {!data.complete && " Commit history is still filling in from GitHub after each run of the default ref, so this list may be partial."}
              </p>
              {data.commits.length > 0 && (
                <ol className="commit-list">
                  {data.commits.map((commit) => (
                    <li key={commit.sha}>
                      <div className="commit-head">
                        <a href={`${web}/commit/${commit.sha}`} target="_blank" rel="noreferrer"><code>{commit.sha.slice(0, 8)}</code></a>
                        <strong>{commit.subject}</strong>
                      </div>
                      <div className="commit-meta">
                        <span>{date(commit.committedAt)}</span>
                        {commit.pullRequest !== null && (
                          <a href={`${web}/pull/${commit.pullRequest}`} target="_blank" rel="noreferrer">PR #{commit.pullRequest}</a>
                        )}
                        {ticketUrlTemplate &&
                          commit.ticketKeys.map((ticket) => (
                            <a key={ticket} href={ticketUrlTemplate.replaceAll("{key}", encodeURIComponent(ticket))} target="_blank" rel="noreferrer">{ticket}</a>
                          ))}
                        {commit.configFiles.length > 0 && (
                          <span className="commit-config" title={commit.configFiles.join(", ")}>Changed test config</span>
                        )}
                        {commit.uncoveredInTouchedFiles > 0 ? (
                          <span className="file-up">
                            Touched {commit.filesGainingUncovered.length} {commit.filesGainingUncovered.length === 1 ? "file" : "files"} that gained {commit.uncoveredInTouchedFiles.toLocaleString()} uncovered {metric}
                          </span>
                        ) : (
                          <span>{commit.touchedFiles} {commit.touchedFiles === 1 ? "file" : "files"} in the app{commit.filesUnknown ? ", file list incomplete" : ""}</span>
                        )}
                      </div>
                      {commit.filesGainingUncovered.length > 0 && (
                        <ul className="commit-files">
                          {commit.filesGainingUncovered.slice(0, 5).map((file) => (
                            <li key={file.path}><code className="gap-path">{file.path}</code> +{file.deltaUncovered.toLocaleString()}</li>
                          ))}
                          {commit.filesGainingUncovered.length > 5 && <li className="muted">and {commit.filesGainingUncovered.length - 5} more</li>}
                        </ul>
                      )}
                    </li>
                  ))}
                </ol>
              )}
              {data.commits.some((commit) => commit.uncoveredInTouchedFiles > 0) && (
                <p className="muted">A file changed by several commits counts toward each of them: history is kept per run, not per commit.</p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
