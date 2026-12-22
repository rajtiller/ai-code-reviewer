import { SEVERITIES, severityRank, type Severity } from "./config.js";
import type { SkippedFile } from "./context.js";
import type { FilterResult, PlacedFinding } from "./filter.js";

export const SUMMARY_MARKER = "<!-- ai-code-reviewer:summary -->";
const MAX_COMMENT_CHARS = 60_000; // GitHub's limit is 65,536

const SEVERITY_LABEL: Record<Severity, string> = {
  critical: "🔴 Critical",
  high: "🟠 High",
  medium: "🟡 Medium",
  low: "🔵 Low",
};

const FOOTER =
  "<sub>Automated review by ai-code-reviewer. It only leaves comments: it never approves, requests changes, or merges. Findings can be wrong; use your judgment.</sub>";

/**
 * Model output is posted verbatim, so neutralize anything that could ping
 * people or spoof this tool's hidden markers.
 */
export function sanitize(s: string): string {
  return s
    .replace(/<!--/g, "&lt;!--")
    .replace(/(^|[^\w`])@(?=[A-Za-z0-9])/g, "$1@\u200b");
}

function fence(code: string, lang = ""): string {
  const longest = Math.max(2, ...[...code.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = "`".repeat(longest + 1);
  return `${ticks}${lang}\n${code.replace(/\n+$/, "")}\n${ticks}`;
}

const LANG_BY_EXT: Record<string, string> = {
  ts: "ts", tsx: "tsx", js: "js", jsx: "jsx", mjs: "js", cjs: "js", py: "python", go: "go", rs: "rust",
  java: "java", kt: "kotlin", rb: "ruby", php: "php", cs: "csharp", swift: "swift", c: "c", h: "c",
  cpp: "cpp", hpp: "cpp", sh: "bash", sql: "sql", yml: "yaml", yaml: "yaml", json: "json", tf: "hcl",
};
const langFor = (path: string) => LANG_BY_EXT[path.split(".").pop()?.toLowerCase() ?? ""] ?? "";

const titleCase = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function inlineCommentBody(f: PlacedFinding): string {
  const parts = [
    `**${SEVERITY_LABEL[f.severity]} · ${titleCase(f.category)}:** ${sanitize(f.title)}`,
    sanitize(f.explanation),
  ];
  if (f.suggestion?.trim()) parts.push(`**Suggested fix:**\n${fence(sanitize(f.suggestion), langFor(f.path))}`);
  parts.push(`<sub>Confidence ${f.confidence}% · AI code review</sub>\n<!-- ai-review-fp:${f.fingerprint} -->`);
  return parts.join("\n\n");
}

export interface SummaryArgs {
  platform: "github" | "gitea";
  webBaseUrl: string;
  headSha: string;
  model: string;
  threshold: number;
  overview: string;
  filtered: FilterResult;
  reviewedCount: number;
  skipped: SkippedFile[];
  ignoredCount: number;
}

export function fileLink(platform: "github" | "gitea", webBase: string, sha: string, path: string, line?: number): string {
  const p = path.split("/").map(encodeURIComponent).join("/");
  const anchor = line ? `#L${line}` : "";
  return platform === "github" ? `${webBase}/blob/${sha}/${p}${anchor}` : `${webBase}/src/commit/${sha}/${p}${anchor}`;
}

export function summaryBody(a: SummaryArgs): string {
  const kept = a.filtered.kept;
  const lines: string[] = [SUMMARY_MARKER, "## AI Code Review", ""];
  lines.push(
    `Reviewed **${a.reviewedCount}** file${a.reviewedCount === 1 ? "" : "s"} at \`${a.headSha.slice(0, 7)}\` with \`${a.model}\`. Showing findings with confidence ≥ ${a.threshold}%.`,
    "",
  );
  if (a.overview.trim()) lines.push(sanitize(a.overview.trim()), "");

  if (kept.length === 0) {
    lines.push("**No high-confidence issues found.**", "");
  } else {
    lines.push("| Severity | Findings |", "|---|---|");
    for (const s of SEVERITIES) {
      const n = kept.filter((f) => f.severity === s).length;
      if (n) lines.push(`| ${SEVERITY_LABEL[s]} | ${n} |`);
    }
    lines.push("");

    for (const s of SEVERITIES) {
      const group = kept.filter((f) => f.severity === s);
      if (!group.length) continue;
      lines.push(`### ${SEVERITY_LABEL[s]} (${group.length})`, "");
      for (const f of group) {
        const loc = f.anchor?.line ?? f.line;
        const link = fileLink(a.platform, a.webBaseUrl, a.headSha, f.path, loc);
        const where = f.inline
          ? "inline comment"
          : f.alreadyPosted
            ? "commented earlier"
            : f.anchor
              ? "not posted inline (comment limit reached)"
              : "outside the diff";
        lines.push(`- [\`${f.path}:${loc}\`](${link}) **${sanitize(f.title)}** · ${titleCase(f.category)} · ${f.confidence}% · _${where}_`);
        if (!f.inline && !f.alreadyPosted) {
          const detail = [sanitize(f.explanation)];
          if (f.suggestion?.trim()) detail.push(fence(sanitize(f.suggestion), langFor(f.path)));
          lines.push("", "  <details><summary>Details</summary>", "", indent(detail.join("\n\n"), 2), "", "  </details>", "");
        }
      }
      lines.push("");
    }
  }

  const hidden = a.filtered.belowThreshold + a.filtered.belowSeverity;
  const notes: string[] = [];
  if (hidden) notes.push(`${hidden} lower-confidence or lower-severity finding${hidden === 1 ? " was" : "s were"} hidden.`);
  if (a.filtered.unknownPath) notes.push(`${a.filtered.unknownPath} finding(s) referenced files outside the reviewed diff and were dropped.`);
  if (a.ignoredCount) notes.push(`${a.ignoredCount} file(s) matched ignore rules.`);
  if (notes.length) lines.push(`<sub>${notes.join(" ")}</sub>`, "");

  if (a.skipped.length) {
    lines.push(`<details><summary>Not reviewed (${a.skipped.length} file${a.skipped.length === 1 ? "" : "s"})</summary>`, "");
    for (const s of a.skipped) lines.push(`- \`${s.path}\`: ${s.reason}`);
    lines.push("", "</details>", "");
  }

  lines.push("---", FOOTER);
  return clamp(lines.join("\n"));
}

export function noticeBody(title: string, message: string, headSha?: string): string {
  return clamp(
    [
      SUMMARY_MARKER,
      "## AI Code Review",
      "",
      `**${title}**${headSha ? ` (\`${headSha.slice(0, 7)}\`)` : ""}`,
      "",
      sanitize(message),
      "",
      "---",
      FOOTER,
    ].join("\n"),
  );
}

const indent = (s: string, n: number) =>
  s
    .split("\n")
    .map((l) => (l ? " ".repeat(n) + l : l))
    .join("\n");

function clamp(body: string): string {
  if (body.length <= MAX_COMMENT_CHARS) return body;
  return `${body.slice(0, MAX_COMMENT_CHARS - 200)}\n\n…\n\n_Summary truncated: too long for one comment. See the inline comments._\n\n${FOOTER}`;
}

const MAX_FIX_CHARS = 50_000;

/** Findings at or above `min` severity, in the order they should be fixed. */
export function selectFixable(findings: PlacedFinding[], min: Severity): PlacedFinding[] {
  return findings.filter((f) => severityRank(f.severity) >= severityRank(min));
}

/** Plain Markdown list of findings for the auto-fix step's prompt. */
export function fixFindingsMarkdown(findings: PlacedFinding[]): string {
  const parts: string[] = [];
  let used = 0;
  findings.forEach((f, i) => {
    const range = f.end_line && f.end_line > f.line ? `lines ${f.line}-${f.end_line}` : `line ${f.line}`;
    const block = [
      `### ${i + 1}. [${f.severity}] ${f.title}`,
      `- File: \`${f.path}\`, ${range}`,
      `- Category: ${f.category}; reviewer confidence: ${f.confidence}%`,
      "",
      f.explanation.trim(),
      ...(f.suggestion?.trim() ? ["", "Reviewer's suggested fix:", fence(f.suggestion, langFor(f.path))] : []),
    ].join("\n");
    if (used + block.length > MAX_FIX_CHARS) return;
    used += block.length;
    parts.push(block);
  });
  if (parts.length < findings.length) parts.push(`(${findings.length - parts.length} more finding(s) omitted for length.)`);
  return parts.join("\n\n");
}
