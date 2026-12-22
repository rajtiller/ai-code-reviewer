import { describe, expect, it } from "vitest";
import { loadDefaultConfig } from "../src/config.js";
import { renderContext, selectFiles, windows } from "../src/context.js";
import { filterFindings } from "../src/filter.js";
import { inlineCommentBody, sanitize, SUMMARY_MARKER, summaryBody } from "../src/format.js";
import { detectPlatformKind } from "../src/platform/detect.js";
import { OUTPUT_JSON_SCHEMA, ModelReviewSchema } from "../src/reviewer.js";

const cfg = loadDefaultConfig();

describe("sanitize", () => {
  it("neutralizes mentions and hidden markers but not emails or code", () => {
    expect(sanitize("ping @alice")).toBe("ping @\u200balice");
    expect(sanitize("mail a@b.com")).toBe("mail a@b.com");
    expect(sanitize("<!-- ai-code-reviewer:summary -->")).toBe("&lt;!-- ai-code-reviewer:summary -->");
  });
});

describe("comment bodies", () => {
  const { files } = selectFiles([{ path: "src/a.ts", status: "modified", patch: "@@ -1 +1,2 @@\n x\n+y" }], cfg);
  const res = filterFindings(
    [
      {
        path: "src/a.ts", line: 2, end_line: null, severity: "critical", category: "security", confidence: 95,
        title: "SQL injection", explanation: "User input reaches the query.", suggestion: "db.query('select ?', [id])",
      },
      {
        path: "src/a.ts", line: 50, end_line: null, severity: "medium", category: "edge-case", confidence: 85,
        title: "Empty list", explanation: "Crashes on [].", suggestion: null,
      },
    ],
    files, cfg, new Set(),
  );

  it("formats an inline comment with severity, fix and fingerprint", () => {
    const body = inlineCommentBody(res.kept[0]!);
    expect(body).toContain("🔴 Critical · Security");
    expect(body).toContain("```ts\ndb.query");
    expect(body).toMatch(/<!-- ai-review-fp:[a-f0-9]{16} -->/);
  });

  it("groups the summary by severity and details findings outside the diff", () => {
    const body = summaryBody({
      platform: "gitea", webBaseUrl: "https://git.example/o/r", headSha: "abcdef1234", model: "m",
      threshold: 80, overview: "Overall fine.", filtered: res, reviewedCount: 1, skipped: [{ path: "big.ts", reason: "too big" }], ignoredCount: 2,
    });
    expect(body.startsWith(SUMMARY_MARKER)).toBe(true);
    expect(body).toContain("### 🔴 Critical (1)");
    expect(body).toContain("### 🟡 Medium (1)");
    expect(body).toContain("https://git.example/o/r/src/commit/abcdef1234/src/a.ts#L2");
    expect(body).toContain("_outside the diff_");
    expect(body).toContain("Crashes on [].");
    expect(body).toContain("Not reviewed (1 file)");
    expect(body).toContain("never approves");
  });
});

describe("context windows", () => {
  it("merges overlapping windows and clamps to file bounds", () => {
    expect(windows([[5, 6], [12, 12], [100, 101]], 5, 103)).toEqual([[1, 17], [95, 103]]);
  });
  it("sends small files whole and large files as windows", () => {
    const hunks = selectFiles([{ path: "a.ts", status: "modified", patch: "@@ -50 +50 @@\n-a\n+b" }], cfg).files[0]!.hunks;
    const small = renderContext("l1\nl2\n", hunks, cfg);
    expect(small).toEqual({ text: "1| l1\n2| l2", whole: true });
    const big = Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join("\n");
    const r = renderContext(big, hunks, { ...cfg, context_lines: 2 });
    expect(r.whole).toBe(false);
    expect(r.text).toContain("lines 48-52 of 1000");
    expect(r.text).toContain("50| line 50");
  });
});

describe("platform detection", () => {
  it("detects Gitea/Forgejo from the runner environment", () => {
    expect(detectPlatformKind("auto", { GITEA_ACTIONS: "true" })).toBe("gitea");
    expect(detectPlatformKind("auto", { FORGEJO_ACTIONS: "true" })).toBe("gitea");
    expect(detectPlatformKind("auto", { GITHUB_API_URL: "https://git.example.com/api/v1" })).toBe("gitea");
    expect(detectPlatformKind("auto", { GITHUB_API_URL: "https://api.github.com" })).toBe("github");
    expect(detectPlatformKind("forgejo", {})).toBe("gitea");
    expect(() => detectPlatformKind("gitlab", {})).toThrow();
  });
});

describe("output schema", () => {
  it("requires every property (structured outputs) and matches the zod schema", () => {
    const item = OUTPUT_JSON_SCHEMA.properties.findings.items;
    expect([...item.required].sort()).toEqual(Object.keys(item.properties).sort());
    const sample = {
      summary: "s",
      findings: [{ path: "a", line: 1, end_line: null, severity: "low", category: "logic", confidence: 80, title: "t", explanation: "e", suggestion: null }],
    };
    expect(ModelReviewSchema.parse(sample)).toEqual(sample);
  });
});

describe("auto-fix output", () => {
  const { files } = selectFiles([{ path: "src/g.js", status: "modified", patch: "@@ -1 +1,3 @@\n x\n+y\n+z" }], cfg);
  const mk = (title: string, severity: "critical" | "high" | "medium" | "low", line: number) => ({
    path: "src/g.js", line, end_line: null, severity, category: "logic" as const, confidence: 90,
    title, explanation: `${title} explained.`, suggestion: severity === "high" ? "return x;" : null,
  });
  const res = filterFindings([mk("Low thing", "low", 2), mk("High thing", "high", 3), mk("Medium thing", "medium", 1)], files, cfg, new Set());

  it("selects findings at or above the minimum severity, most severe first", async () => {
    const { selectFixable } = await import("../src/format.js");
    expect(selectFixable(res.kept, "medium").map((f) => f.title)).toEqual(["High thing", "Medium thing"]);
    expect(selectFixable(res.kept, "low")).toHaveLength(3);
    expect(selectFixable(res.kept, "critical")).toHaveLength(0);
  });

  it("renders a Markdown list with locations and suggested fixes", async () => {
    const { fixFindingsMarkdown, selectFixable } = await import("../src/format.js");
    const md = fixFindingsMarkdown(selectFixable(res.kept, "medium"));
    expect(md).toContain("### 1. [high] High thing");
    expect(md).toContain("- File: `src/g.js`, line 3");
    expect(md).toContain("```js\nreturn x;\n```");
    expect(md).toContain("### 2. [medium] Medium thing");
  });
});
