import picomatch from "picomatch";

export type FileStatus = "added" | "modified" | "removed" | "renamed";

export interface ChangedFile {
  path: string;
  previousPath?: string;
  status: FileStatus;
  /** Hunks only (starting at the first "@@"), or null for binary/too-large/no-content changes. */
  patch: string | null;
}

export interface DiffLine {
  kind: "add" | "del" | "ctx";
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface Hunk {
  header: string;
  oldStart: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

export function parseHunks(patch: string): Hunk[] {
  const hunks: Hunk[] = [];
  let cur: Hunk | null = null;
  let oldLn = 0;
  let newLn = 0;
  for (const raw of patch.split("\n")) {
    const m = HUNK_RE.exec(raw);
    if (m) {
      cur = {
        header: raw,
        oldStart: Number(m[1]),
        newStart: Number(m[3]),
        newCount: m[4] === undefined ? 1 : Number(m[4]),
        lines: [],
      };
      hunks.push(cur);
      oldLn = cur.oldStart;
      newLn = cur.newStart;
      continue;
    }
    if (!cur) continue;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const tag = line[0];
    const text = line.slice(1);
    if (tag === "+") {
      cur.lines.push({ kind: "add", text, oldLine: null, newLine: newLn++ });
    } else if (tag === "-") {
      cur.lines.push({ kind: "del", text, oldLine: oldLn++, newLine: null });
    } else if (tag === " ") {
      cur.lines.push({ kind: "ctx", text, oldLine: oldLn++, newLine: newLn++ });
    } else if (tag === "\\") {
      // "\ No newline at end of file" - not a content line.
    } else if (line === "") {
      // Some tools drop the leading space on empty context lines. Treat as
      // context only while the hunk still expects lines; a trailing "" from
      // split() must not shift numbering.
      const expectedEnd = cur.newStart + cur.newCount;
      if (newLn < expectedEnd) {
        cur.lines.push({ kind: "ctx", text: "", oldLine: oldLn++, newLine: newLn++ });
      }
    }
  }
  return hunks;
}

/** New-file line numbers a review comment can be attached to (added + context lines). */
export function commentableLines(hunks: Hunk[]): Set<number> {
  const s = new Set<number>();
  for (const h of hunks) for (const l of h.lines) if (l.newLine !== null) s.add(l.newLine);
  return s;
}

/** Line numbers added or modified on the new side. */
export function addedLines(hunks: Hunk[]): Set<number> {
  const s = new Set<number>();
  for (const h of hunks) for (const l of h.lines) if (l.kind === "add" && l.newLine !== null) s.add(l.newLine);
  return s;
}

/** New-side [start, end] range covered by each hunk. */
export function hunkRanges(hunks: Hunk[]): Array<[number, number]> {
  return hunks.map((h) => [h.newStart, Math.max(h.newStart, h.newStart + h.newCount - 1)]);
}

/**
 * Render hunks with explicit new-file line numbers so the model can cite
 * exact lines:   "  42 + added",  "  43   context",  "     - removed"
 */
export function annotatePatch(hunks: Hunk[]): string {
  const width = Math.max(
    3,
    ...hunks.flatMap((h) => h.lines.map((l) => String(l.newLine ?? "").length)),
  );
  const out: string[] = [];
  for (const h of hunks) {
    out.push(h.header);
    for (const l of h.lines) {
      const num = l.newLine === null ? " ".repeat(width) : String(l.newLine).padStart(width);
      const mark = l.kind === "add" ? "+" : l.kind === "del" ? "-" : " ";
      out.push(`${num} ${mark} ${l.text}`);
    }
  }
  return out.join("\n");
}

/**
 * Split a full `git diff` (as returned by Gitea's /pulls/{n}.diff) into
 * per-file entries in the same shape the GitHub files API gives.
 */
export function splitUnifiedDiff(diff: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  const sections = diff.split(/^(?=diff --git )/m).filter((s) => s.startsWith("diff --git "));
  for (const sec of sections) {
    const lines = sec.split("\n");
    const header = lines[0] ?? "";
    let oldPath: string | null = null;
    let newPath: string | null = null;
    let status: FileStatus = "modified";
    let renameFrom: string | null = null;
    let renameTo: string | null = null;
    let binary = false;
    let hunkStart = -1;

    for (let i = 1; i < lines.length; i++) {
      const l = lines[i] ?? "";
      if (l.startsWith("@@")) {
        hunkStart = i;
        break;
      }
      if (l.startsWith("new file mode")) status = "added";
      else if (l.startsWith("deleted file mode")) status = "removed";
      else if (l.startsWith("rename from ")) renameFrom = unquote(l.slice(12));
      else if (l.startsWith("rename to ")) renameTo = unquote(l.slice(10));
      else if (l.startsWith("--- ")) oldPath = stripPrefix(unquote(l.slice(4)), "a/");
      else if (l.startsWith("+++ ")) newPath = stripPrefix(unquote(l.slice(4)), "b/");
      else if (l.startsWith("Binary files ") || l.startsWith("GIT binary patch")) binary = true;
    }

    if (renameFrom && renameTo) {
      status = "renamed";
      oldPath = oldPath ?? renameFrom;
      newPath = newPath ?? renameTo;
    }
    if (!newPath || !oldPath) {
      // Binary or mode-only change: fall back to the "diff --git a/x b/y" header.
      const m = /^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/.exec(header);
      oldPath = oldPath ?? m?.[1] ?? null;
      newPath = newPath ?? m?.[2] ?? null;
    }
    const path = status === "removed" ? oldPath : newPath;
    if (!path || path === "/dev/null") continue;

    const patch = !binary && hunkStart >= 0 ? lines.slice(hunkStart).join("\n").replace(/\n+$/, "") : null;
    files.push({
      path,
      previousPath: status === "renamed" && oldPath && oldPath !== "/dev/null" ? oldPath : undefined,
      status,
      patch,
    });
  }
  return files;
}

function stripPrefix(p: string, prefix: string): string {
  if (p === "/dev/null") return p;
  return p.startsWith(prefix) ? p.slice(prefix.length) : p;
}

function unquote(p: string): string {
  const t = p.trim().replace(/\t.*$/, ""); // drop "\t<timestamp>" some tools append
  if (t.startsWith('"') && t.endsWith('"')) {
    return t
      .slice(1, -1)
      .replace(/\\(["\\])/g, "$1")
      .replace(/\\t/g, "\t")
      .replace(/\\n/g, "\n");
  }
  return t;
}

export interface PathFilter {
  (path: string): boolean;
}

/** True when a path should be reviewed. */
export function makePathFilter(include: string[], ignore: string[]): PathFilter {
  const opts = { dot: true };
  const isIgnored = ignore.length ? picomatch(ignore, opts) : () => false;
  const isIncluded = include.length ? picomatch(include, opts) : () => true;
  return (p: string) => isIncluded(p) && !isIgnored(p);
}
