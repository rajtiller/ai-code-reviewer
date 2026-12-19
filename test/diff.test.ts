import { describe, expect, it } from "vitest";
import { addedLines, annotatePatch, commentableLines, makePathFilter, parseHunks, splitUnifiedDiff } from "../src/diff.js";

const PATCH = `@@ -1,4 +1,5 @@
 import x from "x";
-const a = 1;
+const a = 2;
+const b = 3;
 
 export { a };
@@ -20,2 +21,3 @@ function f() {
   return 1;
+  // added
 }`;

describe("parseHunks", () => {
  it("tracks new-file line numbers across hunks", () => {
    const hunks = parseHunks(PATCH);
    expect(hunks).toHaveLength(2);
    expect([...addedLines(hunks)]).toEqual([2, 3, 22]);
    expect([...commentableLines(hunks)].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 21, 22, 23]);
  });

  it("ignores '\\ No newline at end of file'", () => {
    const hunks = parseHunks("@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file");
    expect(hunks[0]!.lines.map((l) => l.kind)).toEqual(["del", "add"]);
    expect([...addedLines(hunks)]).toEqual([1]);
  });

  it("does not count a trailing newline as a context line", () => {
    const hunks = parseHunks("@@ -1,1 +1,1 @@\n-a\n+b\n");
    expect([...commentableLines(hunks)]).toEqual([1]);
  });
});

describe("annotatePatch", () => {
  it("prefixes lines with new-file numbers and leaves removed lines unnumbered", () => {
    const text = annotatePatch(parseHunks(PATCH));
    expect(text).toContain("  2 + const a = 2;");
    expect(text).toContain("    - const a = 1;");
    expect(text).toContain(" 22 +   // added");
  });
});

describe("splitUnifiedDiff", () => {
  const DIFF = `diff --git a/src/a.ts b/src/a.ts
index 111..222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1 +1 @@
-old
+new
diff --git a/new.txt b/new.txt
new file mode 100644
index 000..333
--- /dev/null
+++ b/new.txt
@@ -0,0 +1,2 @@
+hello
+world
diff --git a/gone.txt b/gone.txt
deleted file mode 100644
--- a/gone.txt
+++ /dev/null
@@ -1 +0,0 @@
-bye
diff --git a/old/name.ts b/new/name.ts
similarity index 90%
rename from old/name.ts
rename to new/name.ts
--- a/old/name.ts
+++ b/new/name.ts
@@ -1 +1 @@
-x
+y
diff --git a/logo.png b/logo.png
index 444..555 100644
Binary files a/logo.png and b/logo.png differ
diff --git a/only/renamed.ts b/moved/renamed.ts
similarity index 100%
rename from only/renamed.ts
rename to moved/renamed.ts
`;
  it("splits files and detects status", () => {
    const files = splitUnifiedDiff(DIFF);
    expect(files.map((f) => [f.path, f.status])).toEqual([
      ["src/a.ts", "modified"],
      ["new.txt", "added"],
      ["gone.txt", "removed"],
      ["new/name.ts", "renamed"],
      ["logo.png", "modified"],
      ["moved/renamed.ts", "renamed"],
    ]);
    expect(files[3]!.previousPath).toBe("old/name.ts");
    expect(files[4]!.patch).toBeNull();
    expect(files[5]!.patch).toBeNull();
    expect(files[1]!.patch).toBe("@@ -0,0 +1,2 @@\n+hello\n+world");
  });
});

describe("makePathFilter", () => {
  const keep = makePathFilter([], ["**/node_modules/**", "**/dist/**", "**/*.min.js", "**/package-lock.json"]);
  it("ignores default paths at any depth, including the root", () => {
    expect(keep("node_modules/x/index.js")).toBe(false);
    expect(keep("packages/a/node_modules/x.js")).toBe(false);
    expect(keep("dist/index.js")).toBe(false);
    expect(keep("web/app.min.js")).toBe(false);
    expect(keep("package-lock.json")).toBe(false);
    expect(keep("src/index.ts")).toBe(true);
    expect(keep(".github/workflows/ci.yml")).toBe(true);
  });
  it("applies include_paths before ignores", () => {
    const only = makePathFilter(["src/**"], ["**/*.test.ts"]);
    expect(only("src/a.ts")).toBe(true);
    expect(only("src/a.test.ts")).toBe(false);
    expect(only("lib/a.ts")).toBe(false);
  });
});
