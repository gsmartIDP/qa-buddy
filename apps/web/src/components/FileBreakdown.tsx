import { useState } from "react";
import type { CoverageFileRun, CoverageMetricName, FileChangeKind, FileMovementSummary } from "@qa-buddy/shared";
import { api } from "../api";

interface FileMovementResponse extends FileMovementSummary {
  available: boolean;
  historyStart: string | null;
  from: CoverageFileRun | null;
  to: CoverageFileRun | null;
}

const kindLabels: Record<FileChangeKind, string> = {
  new: "New file",
  removed: "Removed",
  grew: "Grew",
  "lost-coverage": "Lost coverage",
  improved: "Improved",
  changed: "Changed"
};

/** Files shown before "Show all". */
const FIRST_FILES = 10;

const signed = (value: number) => `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value).toLocaleString()}`;
const date = (value: string) => new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(value));
const side = (value: { covered: number; total: number } | null) => (value ? `${value.covered.toLocaleString()} of ${value.total.toLocaleString()}` : "—");

/** An app's change between two runs, file by file, loaded when first opened. */
export function FileBreakdown({
  repositoryId,
  appName,
  fromRunId,
  toRunId,
  metric
}: {
  repositoryId: string;
  appName: string;
  fromRunId: string;
  toRunId: string;
  metric: CoverageMetricName;
}) {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<{ key: string; data: FileMovementResponse } | null>(null);
  const [error, setError] = useState("");
  const [showAll, setShowAll] = useState(false);
  const key = `${fromRunId}:${toRunId}:${metric}`;
  const data = result?.key === key ? result.data : null;

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (!next || data) return;
    setError("");
    const query = new URLSearchParams({ app: appName, from: fromRunId, to: toRunId, metric });
    api<FileMovementResponse>(`/api/repositories/${repositoryId}/coverage/movement/files?${query}`)
      .then((response) => setResult({ key, data: response }))
      .catch((caught: Error) => setError(caught.message));
  };

  const files = data ? (showAll ? data.files : data.files.slice(0, FIRST_FILES)) : [];

  return (
    <div className="file-breakdown">
      <button type="button" className="text-button" aria-expanded={open} onClick={toggle}>
        {open ? "Hide files" : "Show files"}
      </button>
      {open && (
        <div className="file-breakdown-body">
          {error && <p className="inline-error" role="alert">{error}</p>}
          {!data && !error && <p className="muted">Loading files…</p>}
          {data && !data.available && (
            <p className="muted">
              {data.historyStart
                ? `File history for this app starts on ${date(data.historyStart)}, so changes before then can't be broken down by file.`
                : "No file history for this app yet. It builds up from each run of the default ref."}
            </p>
          )}
          {data?.available && (
            <>
              {data.bulkFolder && (
                <p className="file-breakdown-bulk">
                  Most of the size change is{" "}
                  {[
                    data.bulkFolder.newFiles ? `${data.bulkFolder.newFiles} new files` : "",
                    data.bulkFolder.removedFiles ? `${data.bulkFolder.removedFiles} removed files` : ""
                  ]
                    .filter(Boolean)
                    .join(" and ")}{" "}
                  in <code>{data.bulkFolder.folder}</code> ({signed(data.bulkFolder.deltaTotal)} {metric}). Check whether this folder should be counted.
                </p>
              )}
              <p className="muted">
                {data.files.length
                  ? `${data.files.length} ${data.files.length === 1 ? "file" : "files"} changed, ${data.newFiles} new and ${data.removedFiles} removed, adding ${signed(data.deltaUncovered)} uncovered ${metric} in all.`
                  : `No file's ${metric} counts changed between these runs.`}
              </p>
              {files.length > 0 && (
                <div className="table-scroll">
                  <table className="coverage-table compact file-breakdown-table">
                    <thead>
                      <tr><th>File</th><th>Change</th><th>Covered before</th><th>Covered after</th><th>Net uncovered</th></tr>
                    </thead>
                    <tbody>
                      {files.map((file) => (
                        <tr key={file.path}>
                          <td><code className="gap-path">{file.path}</code></td>
                          <td><span className={`file-kind ${file.kind}`}>{kindLabels[file.kind]}</span></td>
                          <td>{side(file.before)}</td>
                          <td>{side(file.after)}</td>
                          <td className={file.deltaUncovered > 0 ? "file-up" : file.deltaUncovered < 0 ? "file-down" : ""}>{signed(file.deltaUncovered)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {data.files.length > FIRST_FILES && (
                <button type="button" className="text-button" onClick={() => setShowAll(!showAll)}>
                  {showAll ? "Show fewer files" : `Show all ${data.files.length} files`}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
