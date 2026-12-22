import { describe, expect, it } from "vitest";
import { loadDefaultConfig, resolveConfig } from "../src/config.js";

const defaults = loadDefaultConfig();

describe("config", () => {
  it("loads valid defaults", () => {
    expect(defaults.confidence_threshold).toBe(80);
    expect(defaults.model).toBe("claude-haiku-5-5");
    expect(defaults.ignore_paths).toContain("**/node_modules/**");
  });

  it("merges repo config and appends ignore paths", () => {
    const cfg = resolveConfig(defaults, "confidence_threshold: 90\nignore_paths: ['docs/**']\n", {});
    expect(cfg.confidence_threshold).toBe(90);
    expect(cfg.ignore_paths).toContain("docs/**");
    expect(cfg.ignore_paths).toContain("**/node_modules/**");
  });

  it("can replace default ignores", () => {
    const cfg = resolveConfig(defaults, "replace_default_ignores: true\nignore_paths: ['x/**']\n", {});
    expect(cfg.ignore_paths).toEqual(["x/**"]);
  });

  it("applies action inputs last", () => {
    const cfg = resolveConfig(defaults, "confidence_threshold: 90", {
      confidenceThreshold: "70",
      model: "claude-sonnet-5-5",
      ignorePaths: "a/**, b/**",
    });
    expect(cfg.confidence_threshold).toBe(70);
    expect(cfg.model).toBe("claude-sonnet-5-5");
    expect(cfg.ignore_paths).toEqual(expect.arrayContaining(["a/**", "b/**"]));
  });

  it("rejects unknown keys and bad values with a clear error", () => {
    expect(() => resolveConfig(defaults, "confidence_treshold: 50", {})).toThrow(/confidence_treshold/);
    expect(() => resolveConfig(defaults, "confidence_threshold: 150", {})).toThrow(/Invalid repo config/);
    expect(() => resolveConfig(defaults, null, { confidenceThreshold: "high" })).toThrow(/0-100/);
    expect(() => resolveConfig(defaults, "a: [", {})).toThrow(/YAML/);
  });

  it("treats an empty file as no overrides", () => {
    expect(resolveConfig(defaults, "# nothing\n", {})).toEqual(defaults);
  });
});
