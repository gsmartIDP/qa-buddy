import type { FileMovement } from "./file-movement.js";
import { ticketKeys } from "./ticket-keys.js";
import type { StoredCommit } from "./types.js";

/**
 * Links an app's coverage change to the commits in the same span: which
 * commits touched the app, and which touched the files that gained untested
 * code. A file changed by several commits counts toward each of them, since
 * per-file history records runs, not commits.
 */

/** The PR number from a squash-merge subject ("Fix it (#123)") or a merge commit ("Merge pull request #123 from ..."). */
export function pullRequestNumber(subject: string): number | null {
  const match = /\(#(\d+)\)\s*$/.exec(subject) ?? /^Merge pull request #(\d+)\b/.exec(subject);
  return match ? Number(match[1]) : null;
}

/** Parses a commit message into the fields QA Buddy keeps. */
export function describeCommit(message: string): Pick<StoredCommit, "subject" | "pullRequest" | "ticketKeys"> {
  const subject = message.split("\n", 1)[0]!.trim();
  return { subject, pullRequest: pullRequestNumber(subject), ticketKeys: ticketKeys(subject) };
}

/** Test runner and coverage settings whose change can alter what is counted. */
const TEST_CONFIG = /(^|\/)(jest\.config|vitest\.config|vitest\.workspace|vite\.config|\.nycrc|nyc\.config|babel\.config)[^/]*$|(^|\/)\.c8rc[^/]*$/;

export function isTestConfigFile(filePath: string): boolean {
  return TEST_CONFIG.test(filePath);
}

export interface CommitAttribution {
  sha: string;
  subject: string;
  committedAt: string;
  pullRequest: number | null;
  ticketKeys: string[];
  /** Files in the app the commit touched. */
  touchedFiles: number;
  /** Touched files that gained uncovered code between the two runs, most first. */
  filesGainingUncovered: Array<{ path: string; deltaUncovered: number }>;
  /** Sum over those files. Shared with other commits that touched the same files. */
  uncoveredInTouchedFiles: number;
  /** Test or coverage settings the commit changed in the app or at the repository root; a likely measurement change. */
  configFiles: string[];
  /** True when the commit's files were not fetched (merge commits) or only partly listed. */
  filesUnknown: boolean;
}

const inApp = (filePath: string, appDirectory: string) => !appDirectory || filePath === appDirectory || filePath.startsWith(`${appDirectory}/`);
const atRoot = (filePath: string) => !filePath.includes("/");

/**
 * The commits that touched the app, those touching files that gained the most
 * untested code first. Commits that did not touch the app are left out.
 */
export function attributeCommits(commits: StoredCommit[], files: FileMovement[], appDirectory: string): CommitAttribution[] {
  const gained = new Map(files.filter((file) => file.deltaUncovered > 0).map((file) => [file.path, file.deltaUncovered]));
  const attributions: CommitAttribution[] = [];
  for (const commit of commits) {
    const touched = (commit.files ?? []).filter((filePath) => inApp(filePath, appDirectory));
    const configFiles = (commit.files ?? []).filter((filePath) => isTestConfigFile(filePath) && (inApp(filePath, appDirectory) || atRoot(filePath)));
    const filesUnknown = commit.files === null || commit.filesTruncated;
    if (touched.length === 0 && configFiles.length === 0) continue;
    const filesGainingUncovered = touched
      .filter((filePath) => gained.has(filePath))
      .map((filePath) => ({ path: filePath, deltaUncovered: gained.get(filePath)! }))
      .sort((a, b) => b.deltaUncovered - a.deltaUncovered || a.path.localeCompare(b.path));
    attributions.push({
      sha: commit.sha,
      subject: commit.subject,
      committedAt: commit.committedAt,
      pullRequest: commit.pullRequest,
      ticketKeys: commit.ticketKeys,
      touchedFiles: touched.length,
      filesGainingUncovered,
      uncoveredInTouchedFiles: filesGainingUncovered.reduce((sum, file) => sum + file.deltaUncovered, 0),
      configFiles,
      filesUnknown
    });
  }
  return attributions.sort(
    (a, b) =>
      b.uncoveredInTouchedFiles - a.uncoveredInTouchedFiles ||
      b.configFiles.length - a.configFiles.length ||
      b.committedAt.localeCompare(a.committedAt)
  );
}

/** The deepest folder holding every path, or "" when they share none. */
export function commonDirectory(paths: string[]): string {
  if (paths.length === 0) return "";
  let prefix = paths[0]!.split("/").slice(0, -1);
  for (const filePath of paths.slice(1)) {
    const parts = filePath.split("/").slice(0, -1);
    let index = 0;
    while (index < prefix.length && index < parts.length && prefix[index] === parts[index]) index += 1;
    prefix = prefix.slice(0, index);
    if (prefix.length === 0) break;
  }
  return prefix.join("/");
}
