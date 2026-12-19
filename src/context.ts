import type { ReviewConfig } from "./config.js";
import {
  annotatePatch,
  commentableLines,
  hunkRanges,
  makePathFilter,
  parseHunks,
  type ChangedFile,
  type FileStatus,
  type Hunk,
} from "./diff.js";
import { log } from "./logger.js";
import type { Platform, PullRequestInfo } from "./platform/types.js";

export interface ReviewedFile {
  path: string;
  previousPath?: string;
  status: FileStatus;
  hunks: Hunk[];
  annotated: string;
  commentable: Set<number>;
}

export interface SkippedFile {
  path: string;
  reason: string;
}

export interface ReviewInput {
  files: ReviewedFile[];
  skipped: SkippedFile[];
  /** Files matched by ignore rules (not reported individually in the summary). */
  ignoredCount: number;
  context: Array<{ path: string; text: string; whole: boolean }>;
  contextOmitted: string[];
}

/** Select, budget and annotate the PR's changes. Pure apart from no I/O. */
export function selectFiles(changed: ChangedFile[], cfg: ReviewConfig): Omit<ReviewInput, "context" | "contextOmitted"> {
  const keep = makePathFilter(cfg.include_paths, cfg.ignore_paths);
  const files: ReviewedFile[] = [];
  const skipped: SkippedFile[] = [];
  let ignoredCount = 0;
  let diffChars = 0;

  for (const f of changed) {
    if (!keep(f.path)) {
      ignoredCount++;
      continue;
    }
    if (f.status === "removed") {
      skipped.push({ path: f.path, reason: "deleted" });
      continue;
    }
    if (!f.patch) {
      skipped.push({ path: f.path, reason: "binary, empty, or too large for the host to return a diff" });
      continue;
    }
    if (files.length >= cfg.max_files) {
      skipped.push({ path: f.path, reason: `over the max_files limit (${cfg.max_files})` });
      continue;
    }
    const hunks = parseHunks(f.patch);
    if (hunks.length === 0) {
      skipped.push({ path: f.path, reason: "no text hunks" });
      continue;
    }
    const annotated = annotatePatch(hunks);
    if (diffChars + annotated.length > cfg.max_diff_chars) {
      skipped.push({ path: f.path, reason: `over the max_diff_chars budget (${cfg.max_diff_chars})` });
      continue;
    }
    diffChars += annotated.length;
    files.push({
      path: f.path,
      previousPath: f.previousPath,
      status: f.status,
      hunks,
      annotated,
      commentable: commentableLines(hunks),
    });
  }
  return { files, skipped, ignoredCount };
}

/** Merge [start,end] ranges widened by `pad`, clamped to [1, max]. */
export function windows(ranges: Array<[number, number]>, pad: number, max: number): Array<[number, number]> {
  const widened = ranges
    .map(([s, e]) => [Math.max(1, s - pad), Math.min(max, e + pad)] as [number, number])
    .filter(([s, e]) => s <= e)
    .sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const r of widened) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else out.push([...r]);
  }
  return out;
}

export function numberLines(lines: string[], start: number, end: number): string {
  const width = String(end).length;
  const out: string[] = [];
  for (let i = start; i <= end; i++) out.push(`${String(i).padStart(width)}| ${lines[i - 1] ?? ""}`);
  return out.join("\n");
}

export function renderContext(content: string, hunks: Hunk[], cfg: ReviewConfig): { text: string; whole: boolean } {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length <= cfg.full_file_max_lines) {
    return { text: numberLines(lines, 1, lines.length), whole: true };
  }
  const parts = windows(hunkRanges(hunks), cfg.context_lines, lines.length).map(
    ([s, e]) => `... lines ${s}-${e} of ${lines.length} ...\n${numberLines(lines, s, e)}`,
  );
  return { text: parts.join("\n"), whole: false };
}

export async function buildReviewInput(
  platform: Platform,
  pr: PullRequestInfo,
  changed: ChangedFile[],
  cfg: ReviewConfig,
): Promise<ReviewInput> {
  const sel = selectFiles(changed, cfg);
  const context: ReviewInput["context"] = [];
  const contextOmitted: string[] = [];

  if (cfg.max_context_chars > 0) {
    const contents = await mapLimit(sel.files, 6, async (f) => {
      try {
        return await platform.getFileContent(f.path, pr.headSha);
      } catch (e) {
        log.warn(`Could not fetch ${f.path} for context: ${(e as Error).message}`);
        return null;
      }
    });
    let used = 0;
    sel.files.forEach((f, i) => {
      const content = contents[i];
      if (content == null) {
        contextOmitted.push(f.path);
        return;
      }
      if (content.includes("\u0000")) return; // binary that slipped through
      const rendered = renderContext(content, f.hunks, cfg);
      if (used + rendered.text.length > cfg.max_context_chars) {
        contextOmitted.push(f.path);
        return;
      }
      used += rendered.text.length;
      context.push({ path: f.path, ...rendered });
    });
  }
  return { ...sel, context, contextOmitted };
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  });
  await Promise.all(workers);
  return out;
}
