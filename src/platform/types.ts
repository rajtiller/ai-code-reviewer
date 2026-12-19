import type { ChangedFile } from "../diff.js";

export interface PullRequestInfo {
  number: number;
  title: string;
  body: string;
  draft: boolean;
  headSha: string;
  baseSha: string;
  baseRef: string;
  headRef: string;
  author: string;
  htmlUrl: string;
}

export interface IssueComment {
  id: number;
  body: string;
}

export interface InlineComment {
  path: string;
  /** New-file line the comment ends on. */
  line: number;
  /** Optional first line of a multi-line range (GitHub only; ignored on Gitea). */
  startLine?: number;
  body: string;
}

/**
 * Everything the reviewer needs from a code host. Deliberately has NO method
 * that approves, requests changes, merges or closes: the reviewer can only
 * read and comment.
 */
export interface Platform {
  readonly name: "github" | "gitea";
  readonly repo: { owner: string; name: string };
  /** Base URL for links to files in the web UI, e.g. https://github.com/o/r */
  readonly webBaseUrl: string;

  getPullRequest(n: number): Promise<PullRequestInfo>;
  listChangedFiles(n: number): Promise<ChangedFile[]>;
  /** Raw file contents at a commit, or null if the file does not exist there. */
  getFileContent(path: string, ref: string): Promise<string | null>;
  listIssueComments(n: number): Promise<IssueComment[]>;
  createIssueComment(n: number, body: string): Promise<void>;
  updateIssueComment(id: number, body: string): Promise<void>;
  /** Bodies of existing inline review comments (used to avoid re-posting). */
  listReviewCommentBodies(n: number): Promise<string[]>;
  /** Post a review whose event is always COMMENT. */
  createCommentReview(n: number, commitSha: string, body: string, comments: InlineComment[]): Promise<void>;
}

/** The only review event this tool ever sends. */
export const REVIEW_EVENT = "COMMENT" as const;
