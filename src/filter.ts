import { createHash } from "node:crypto";
import { severityRank, type ReviewConfig } from "./config.js";
import type { ReviewedFile } from "./context.js";
import type { Finding } from "./reviewer.js";

export interface PlacedFinding extends Finding {
  fingerprint: string;
  /** Where an inline comment goes, or null if the line is outside the diff. */
  anchor: { line: number; startLine?: number } | null;
  /** True once chosen for an inline comment in this run. */
  inline: boolean;
  /** True if an identical comment already exists on the PR from an earlier run. */
  alreadyPosted: boolean;
}

export interface FilterResult {
  kept: PlacedFinding[];
  belowThreshold: number;
  belowSeverity: number;
  unknownPath: number;
  duplicates: number;
}

export const FINGERPRINT_RE = /<!-- ai-review-fp:([a-f0-9]{16}) -->/g;

export function fingerprint(f: Pick<Finding, "path" | "title" | "category">): string {
  const norm = f.title.toLowerCase().replace(/`/g, "").replace(/[^a-z0-9]+/g, " ").trim();
  return createHash("sha256").update(`${f.path}\n${f.category}\n${norm}`).digest("hex").slice(0, 16);
}

export function normalizePath(p: string): string {
  return p.trim().replace(/^\.\//, "").replace(/^[ab]\//, "");
}

export function filterFindings(
  findings: Finding[],
  files: ReviewedFile[],
  cfg: ReviewConfig,
  existingFingerprints: Set<string>,
): FilterResult {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const minRank = severityRank(cfg.min_severity);
  const res: FilterResult = { kept: [], belowThreshold: 0, belowSeverity: 0, unknownPath: 0, duplicates: 0 };
  const seen = new Set<string>();

  for (const raw of findings) {
    const f: Finding = {
      ...raw,
      path: normalizePath(raw.path),
      confidence: Math.max(0, Math.min(100, Math.round(raw.confidence))),
    };
    if (f.confidence < cfg.confidence_threshold) {
      res.belowThreshold++;
      continue;
    }
    if (severityRank(f.severity) < minRank) {
      res.belowSeverity++;
      continue;
    }
    let file = byPath.get(f.path);
    if (!file) {
      // Tolerate a model that dropped a leading directory, but only when unambiguous.
      const matches = files.filter((x) => x.path.endsWith(`/${f.path}`));
      if (matches.length === 1) {
        file = matches[0]!;
        f.path = file.path;
      }
    }
    if (!file) {
      res.unknownPath++;
      continue;
    }

    const fp = fingerprint(f);
    const lineKey = `${f.path}:${f.line}:${f.category}`;
    if (seen.has(fp) || seen.has(lineKey)) {
      res.duplicates++;
      continue;
    }
    seen.add(fp);
    seen.add(lineKey);

    res.kept.push({
      ...f,
      fingerprint: fp,
      anchor: anchorFor(f, file.commentable),
      inline: false,
      alreadyPosted: existingFingerprints.has(fp),
    });
  }

  res.kept.sort((a, b) => severityRank(b.severity) - severityRank(a.severity) || b.confidence - a.confidence);

  let budget = cfg.max_inline_comments;
  for (const f of res.kept) {
    if (budget <= 0) break;
    if (f.anchor && !f.alreadyPosted) {
      f.inline = true;
      budget--;
    }
  }
  return res;
}

/** Pick a commentable line for a finding, or null if it lies outside the diff. */
export function anchorFor(f: Pick<Finding, "line" | "end_line">, commentable: Set<number>): PlacedFinding["anchor"] {
  const start = f.line;
  const end = f.end_line && f.end_line > start ? f.end_line : start;
  if (commentable.has(end)) {
    // A multi-line range must lie entirely within the diff to be valid.
    let contiguous = true;
    for (let l = start; l < end; l++) if (!commentable.has(l)) contiguous = false;
    return end > start && contiguous ? { line: end, startLine: start } : { line: end };
  }
  if (commentable.has(start)) return { line: start };
  for (let l = start + 1; l < end; l++) if (commentable.has(l)) return { line: l };
  return null;
}

export function collectFingerprints(bodies: string[]): Set<string> {
  const s = new Set<string>();
  for (const b of bodies) for (const m of b.matchAll(FINGERPRINT_RE)) if (m[1]) s.add(m[1]);
  return s;
}
