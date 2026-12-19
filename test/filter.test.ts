import { describe, expect, it } from "vitest";
import { loadDefaultConfig } from "../src/config.js";
import { selectFiles } from "../src/context.js";
import type { ChangedFile } from "../src/diff.js";
import { anchorFor, collectFingerprints, filterFindings, fingerprint } from "../src/filter.js";
import type { Finding } from "../src/reviewer.js";

const cfg = { ...loadDefaultConfig(), confidence_threshold: 80, max_inline_comments: 2 };
const changed: ChangedFile[] = [
  { path: "src/app.ts", status: "modified", patch: "@@ -10,3 +10,4 @@\n a\n+b\n+c\n d" },
];
const { files } = selectFiles(changed, cfg);

const f = (o: Partial<Finding>): Finding => ({
  path: "src/app.ts",
  line: 11,
  end_line: null,
  severity: "high",
  category: "correctness",
  confidence: 90,
  title: "Bug",
  explanation: "x",
  suggestion: null,
  ...o,
});

describe("filterFindings", () => {
  it("drops low confidence, low severity, unknown paths and duplicates", () => {
    const res = filterFindings(
      [
        f({ title: "kept" }),
        f({ title: "low conf", confidence: 79 }),
        f({ title: "unknown", path: "other.ts" }),
        f({ title: "kept", line: 12 }), // same fingerprint
      ],
      files,
      cfg,
      new Set(),
    );
    expect(res.kept.map((k) => k.title)).toEqual(["kept"]);
    expect(res.belowThreshold).toBe(1);
    expect(res.unknownPath).toBe(1);
    expect(res.duplicates).toBe(1);
  });

  it("respects min_severity", () => {
    const res = filterFindings([f({ severity: "low" })], files, { ...cfg, min_severity: "medium" }, new Set());
    expect(res.kept).toHaveLength(0);
    expect(res.belowSeverity).toBe(1);
  });

  it("sorts by severity then confidence and caps inline comments", () => {
    const res = filterFindings(
      [
        f({ title: "a", severity: "low", confidence: 99 }),
        f({ title: "b", severity: "critical", confidence: 85, line: 12 }),
        f({ title: "c", severity: "critical", confidence: 95, line: 10 }),
        f({ title: "d", severity: "medium", line: 13 }),
      ],
      files,
      cfg,
      new Set(),
    );
    expect(res.kept.map((k) => k.title)).toEqual(["c", "b", "d", "a"]);
    expect(res.kept.map((k) => k.inline)).toEqual([true, true, false, false]);
  });

  it("does not re-post a finding already commented on an earlier run", () => {
    const existing = new Set([fingerprint(f({ title: "Bug" }))]);
    const res = filterFindings([f({})], files, cfg, existing);
    expect(res.kept[0]!.alreadyPosted).toBe(true);
    expect(res.kept[0]!.inline).toBe(false);
  });

  it("resolves a path missing its leading directory when unambiguous", () => {
    const res = filterFindings([f({ path: "app.ts" })], files, cfg, new Set());
    expect(res.kept[0]!.path).toBe("src/app.ts");
  });

  it("keeps findings outside the diff for the summary only", () => {
    const res = filterFindings([f({ line: 200 })], files, cfg, new Set());
    expect(res.kept[0]!.anchor).toBeNull();
    expect(res.kept[0]!.inline).toBe(false);
  });
});

describe("anchorFor", () => {
  const lines = new Set([10, 11, 12, 13]);
  it("uses a multi-line range only when fully inside the diff", () => {
    expect(anchorFor({ line: 11, end_line: 13 }, lines)).toEqual({ line: 13, startLine: 11 });
    expect(anchorFor({ line: 8, end_line: 11 }, lines)).toEqual({ line: 11 });
    expect(anchorFor({ line: 3, end_line: null }, lines)).toBeNull();
  });
});

describe("fingerprints", () => {
  it("are stable under formatting changes and found in comment bodies", () => {
    const a = fingerprint({ path: "x.ts", category: "logic", title: "`limit` of 0 returns all rows" });
    const b = fingerprint({ path: "x.ts", category: "logic", title: "Limit of 0 returns all rows!" });
    expect(a).toBe(b);
    expect(collectFingerprints([`body\n<!-- ai-review-fp:${a} -->`])).toEqual(new Set([a]));
  });
});
