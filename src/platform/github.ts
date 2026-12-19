import type { ChangedFile, FileStatus } from "../diff.js";
import { encodePath, HttpClient } from "./http.js";
import { REVIEW_EVENT, type InlineComment, type IssueComment, type Platform, type PullRequestInfo } from "./types.js";

const MAX_PAGES = 30; // GitHub's files endpoint stops at 3000 files.

interface GhFile {
  filename: string;
  previous_filename?: string;
  status: string;
  patch?: string;
}

export class GitHubPlatform implements Platform {
  readonly name = "github" as const;
  private readonly http: HttpClient;
  private readonly base: string;

  constructor(
    apiUrl: string,
    token: string,
    readonly repo: { owner: string; name: string },
    readonly webBaseUrl: string,
  ) {
    this.http = new HttpClient({ baseUrl: apiUrl, authHeader: `Bearer ${token}` });
    this.base = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
  }

  async getPullRequest(n: number): Promise<PullRequestInfo> {
    const pr = await this.http.json<any>(`${this.base}/pulls/${n}`, { accept: "application/vnd.github+json" });
    return {
      number: pr.number,
      title: pr.title ?? "",
      body: pr.body ?? "",
      draft: Boolean(pr.draft),
      headSha: pr.head.sha,
      baseSha: pr.base.sha,
      baseRef: pr.base.ref,
      headRef: pr.head.ref,
      author: pr.user?.login ?? "",
      htmlUrl: pr.html_url ?? "",
    };
  }

  async listChangedFiles(n: number): Promise<ChangedFile[]> {
    const out: ChangedFile[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const batch = await this.http.json<GhFile[]>(`${this.base}/pulls/${n}/files?per_page=100&page=${page}`, {
        accept: "application/vnd.github+json",
      });
      for (const f of batch) {
        const status = mapStatus(f.status);
        if (!status) continue;
        out.push({ path: f.filename, previousPath: f.previous_filename, status, patch: f.patch ?? null });
      }
      if (batch.length < 100) break;
    }
    return out;
  }

  async getFileContent(path: string, ref: string): Promise<string | null> {
    return this.http.text(`${this.base}/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`, {
      accept: "application/vnd.github.raw",
      allow404: true,
    });
  }

  async listIssueComments(n: number): Promise<IssueComment[]> {
    const out: IssueComment[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const batch = await this.http.json<any[]>(`${this.base}/issues/${n}/comments?per_page=100&page=${page}`);
      out.push(...batch.map((c) => ({ id: c.id, body: c.body ?? "" })));
      if (batch.length < 100) break;
    }
    return out;
  }

  async createIssueComment(n: number, body: string): Promise<void> {
    await this.http.json(`${this.base}/issues/${n}/comments`, { method: "POST", body: { body } });
  }

  async updateIssueComment(id: number, body: string): Promise<void> {
    await this.http.json(`${this.base}/issues/comments/${id}`, { method: "PATCH", body: { body } });
  }

  async listReviewCommentBodies(n: number): Promise<string[]> {
    const out: string[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const batch = await this.http.json<any[]>(`${this.base}/pulls/${n}/comments?per_page=100&page=${page}`);
      out.push(...batch.map((c) => c.body ?? ""));
      if (batch.length < 100) break;
    }
    return out;
  }

  async createCommentReview(n: number, commitSha: string, body: string, comments: InlineComment[]): Promise<void> {
    await this.http.json(`${this.base}/pulls/${n}/reviews`, {
      method: "POST",
      body: {
        commit_id: commitSha,
        event: REVIEW_EVENT,
        body,
        comments: comments.map((c) => ({
          path: c.path,
          line: c.line,
          side: "RIGHT",
          ...(c.startLine && c.startLine < c.line ? { start_line: c.startLine, start_side: "RIGHT" } : {}),
          body: c.body,
        })),
      },
    });
  }
}

function mapStatus(s: string): FileStatus | null {
  switch (s) {
    case "added":
    case "copied":
      return "added";
    case "removed":
      return "removed";
    case "renamed":
      return "renamed";
    case "modified":
    case "changed":
      return "modified";
    default:
      return null; // "unchanged"
  }
}
