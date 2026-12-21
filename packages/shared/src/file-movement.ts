import type { CoverageFileChange, CoverageMetricName } from "./types.js";

/**
 * Breaks an app's coverage change between two runs down by file, for one
 * metric. The file changes add up to the app's change, so the list accounts
 * for the whole drop.
 */

export type FileChangeKind =
  /** First appeared in the later run. */
  | "new"
  /** Gone from the later run. */
  | "removed"
  /** Grew, with covered code flat or up, so the growth is at least partly untested. */
  | "grew"
  /** Covered code fell. */
  | "lost-coverage"
  /** Uncovered code shrank. */
  | "improved"
  /** Counts changed but uncovered code did not. */
  | "changed";

export interface FileMovement {
  path: string;
  kind: FileChangeKind;
  before: { covered: number; total: number } | null;
  after: { covered: number; total: number } | null;
  deltaTotal: number;
  deltaCovered: number;
  /** Positive means more untested code. */
  deltaUncovered: number;
}

/** A folder holding most of an app's size change through files added or removed in bulk. */
export interface BulkFolder {
  folder: string;
  newFiles: number;
  removedFiles: number;
  /** Net size those added and removed files bring. */
  deltaTotal: number;
}

export interface FileMovementSummary {
  /** Files whose counts moved for this metric, most new uncovered code first. */
  files: FileMovement[];
  newFiles: number;
  removedFiles: number;
  deltaTotal: number;
  deltaUncovered: number;
  /**
   * Set when files added or removed under one folder make up at least half of
   * the size change: usually a sign that what is counted changed, such as
   * build output or generated code coming into coverage.
   */
  bulkFolder: BulkFolder | null;
}

/** Fewest added or removed files under one folder that count as a bulk change. */
export const bulkFolderMinFiles = 5;

const counts = (side: CoverageFileChange["before"], metric: CoverageMetricName) =>
  side ? { covered: side[metric]?.covered ?? 0, total: side[metric]?.total ?? 0 } : null;

function kindOf(before: FileMovement["before"], after: FileMovement["after"], deltaCovered: number, deltaUncovered: number): FileChangeKind {
  if (!before) return "new";
  if (!after) return "removed";
  if (deltaUncovered < 0) return "improved";
  if (deltaUncovered === 0) return "changed";
  return deltaCovered < 0 ? "lost-coverage" : "grew";
}

function ancestors(filePath: string): string[] {
  const parts = filePath.split("/").slice(0, -1);
  return parts.map((_, index) => parts.slice(0, index + 1).join("/"));
}

export function fileMovement(changes: CoverageFileChange[], metric: CoverageMetricName): FileMovementSummary {
  const files: FileMovement[] = [];
  for (const change of changes) {
    const before = counts(change.before, metric);
    const after = counts(change.after, metric);
    const deltaTotal = (after?.total ?? 0) - (before?.total ?? 0);
    const deltaCovered = (after?.covered ?? 0) - (before?.covered ?? 0);
    const deltaUncovered = deltaTotal - deltaCovered;
    if (before && after && deltaTotal === 0 && deltaCovered === 0) continue;
    if (!before && !after) continue;
    files.push({ path: change.path, kind: kindOf(before, after, deltaCovered, deltaUncovered), before, after, deltaTotal, deltaCovered, deltaUncovered });
  }
  files.sort((a, b) => b.deltaUncovered - a.deltaUncovered || a.path.localeCompare(b.path));

  const deltaTotal = files.reduce((sum, one) => sum + one.deltaTotal, 0);
  const deltaUncovered = files.reduce((sum, one) => sum + one.deltaUncovered, 0);

  // The deepest folder whose added and removed files carry at least half the size change.
  const folders = new Map<string, BulkFolder>();
  for (const one of files) {
    if (one.kind !== "new" && one.kind !== "removed") continue;
    for (const folder of ancestors(one.path)) {
      const entry = folders.get(folder) ?? { folder, newFiles: 0, removedFiles: 0, deltaTotal: 0 };
      if (one.kind === "new") entry.newFiles += 1;
      else entry.removedFiles += 1;
      entry.deltaTotal += one.deltaTotal;
      folders.set(folder, entry);
    }
  }
  let bulkFolder: BulkFolder | null = null;
  for (const entry of folders.values()) {
    const fileCount = entry.newFiles + entry.removedFiles;
    if (fileCount < bulkFolderMinFiles || deltaTotal === 0) continue;
    if (Math.sign(entry.deltaTotal) !== Math.sign(deltaTotal) || Math.abs(entry.deltaTotal) * 2 < Math.abs(deltaTotal)) continue;
    if (!bulkFolder || entry.folder.split("/").length > bulkFolder.folder.split("/").length) bulkFolder = entry;
  }

  return {
    files,
    newFiles: files.filter((one) => one.kind === "new").length,
    removedFiles: files.filter((one) => one.kind === "removed").length,
    deltaTotal,
    deltaUncovered,
    bulkFolder
  };
}
