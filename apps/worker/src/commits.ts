import type { QaBuddyDatabase } from "@qa-buddy/db";
import { describeCommit, type StoredCommit } from "@qa-buddy/shared";

/**
 * Fetches the commits behind coverage changes from GitHub: for each pair of
 * consecutive default-ref commits that runs measured, the commits between
 * them and the files each one touched. Runs after every run of the default
 * ref, newest ranges first, within a request budget, so older history fills
 * in over later runs. A commit's files are fetched once.
 */

/** Most compare pages read for one range (100 commits each). */
const MAX_COMPARE_PAGES = 5;
/** GitHub lists at most this many files on a commit's first page. */
const COMMIT_FILES_PAGE = 300;
/** Default number of GitHub requests one run may spend on commit history. */
export const commitRequestBudget = 150;

export interface CompareCommit {
  sha: string;
  message: string;
  committedAt: string;
  parentCount: number;
}

export interface CommitSource {
  /** One page of commits after `base` up to `head`, oldest first, and the total in the range. */
  compare(base: string, head: string, page: number): Promise<{ commits: CompareCommit[]; total: number }>;
  /** Files a commit touched (first page only). */
  commitFiles(sha: string): Promise<string[]>;
}

export class GitHubRequestError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
  }
}

/** A GitHub REST client for one repository, or null when the URL is not a GitHub repository. */
export function githubCommitSource(githubUrl: string, token: string | undefined, fetchImpl: typeof fetch = fetch): CommitSource | null {
  const match = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(githubUrl);
  if (!match) return null;
  const base = `https://api.github.com/repos/${match[1]}/${match[2]}`;
  const get = async (url: string) => {
    const response = await fetchImpl(url, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "qa-buddy",
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      signal: AbortSignal.timeout(20_000)
    });
    if (!response.ok) throw new GitHubRequestError(`GitHub API returned HTTP ${response.status} for ${url.replace(base, "")}`, response.status);
    return response.json();
  };
  return {
    async compare(from, to, page) {
      const body = (await get(`${base}/compare/${from}...${to}?per_page=100&page=${page}`)) as {
        total_commits: number;
        commits: Array<{ sha: string; parents: unknown[]; commit: { message: string; committer?: { date?: string }; author?: { date?: string } } }>;
      };
      return {
        total: body.total_commits,
        commits: body.commits.map((commit) => ({
          sha: commit.sha,
          message: commit.commit.message,
          committedAt: commit.commit.committer?.date ?? commit.commit.author?.date ?? new Date(0).toISOString(),
          parentCount: commit.parents.length
        }))
      };
    },
    async commitFiles(sha) {
      const body = (await get(`${base}/commits/${sha}`)) as { files?: Array<{ filename: string; previous_filename?: string }> };
      return (body.files ?? []).flatMap((file) => (file.previous_filename ? [file.filename, file.previous_filename] : [file.filename]));
    }
  };
}

export interface CommitIngestResult {
  ranges: number;
  commits: number;
  requests: number;
  /** Set when GitHub refused or failed a request; ingestion stops there and resumes next run. */
  error: string | null;
}

export async function ingestCommits(options: {
  database: QaBuddyDatabase;
  repositoryId: string;
  ref: string;
  source: CommitSource;
  budget?: number;
}): Promise<CommitIngestResult> {
  const { database, repositoryId, ref, source } = options;
  let budget = options.budget ?? commitRequestBudget;
  const result: CommitIngestResult = { ranges: 0, commits: 0, requests: 0, error: null };
  const spend = () => {
    budget -= 1;
    result.requests += 1;
  };

  try {
    for (const range of database.listMissingCommitRanges(repositoryId, ref)) {
      if (budget <= 0) break;
      const listed: CompareCommit[] = [];
      let total = 0;
      let pagesRead = 0;
      while (budget > 0 && pagesRead < MAX_COMPARE_PAGES) {
        spend();
        const page = await source.compare(range.fromSha, range.toSha, pagesRead + 1);
        pagesRead += 1;
        total = page.total;
        listed.push(...page.commits);
        if (page.commits.length < 100 || listed.length >= total) break;
      }
      if (listed.length < total && pagesRead < MAX_COMPARE_PAGES) break; // Out of budget mid-range: resume next run.

      const known = database.getCommits(repositoryId, listed.map((commit) => commit.sha));
      const toSave: StoredCommit[] = [];
      let outOfBudget = false;
      for (const commit of listed) {
        const stored = known.get(commit.sha);
        if (stored && (stored.files !== null || stored.parentCount > 1)) continue;
        let files: string[] | null = null;
        if (commit.parentCount <= 1) {
          if (budget <= 0) {
            outOfBudget = true;
            break;
          }
          spend();
          files = await source.commitFiles(commit.sha);
        }
        toSave.push({
          sha: commit.sha,
          ...describeCommit(commit.message),
          committedAt: commit.committedAt,
          parentCount: commit.parentCount,
          files,
          filesTruncated: files !== null && files.length >= COMMIT_FILES_PAGE
        });
      }
      database.saveCommits(repositoryId, toSave);
      result.commits += toSave.length;
      if (outOfBudget) break;
      database.saveCommitRange(repositoryId, range.fromSha, range.toSha, listed.map((commit) => commit.sha), listed.length >= total);
      result.ranges += 1;
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  }
  return result;
}
