import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { setOutput } from "../src/logger.js";

describe("setOutput", () => {
  const prev = process.env.GITHUB_OUTPUT;
  afterEach(() => {
    process.env.GITHUB_OUTPUT = prev;
  });
  it("writes multi-line values in heredoc form", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "out-")), "output");
    process.env.GITHUB_OUTPUT = file;
    setOutput("fix-findings", "line one\nline two");
    expect(readFileSync(file, "utf8")).toMatch(/^fix-findings<<(ghadelimiter_[\w-]+)\nline one\nline two\n\1\n$/);
  });
});
