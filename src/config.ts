import { readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];
export const severityRank = (s: Severity): number => SEVERITIES.length - SEVERITIES.indexOf(s);

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export const ConfigSchema = z
  .object({
    model: z.string().min(1),
    effort: z.enum(EFFORTS),
    confidence_threshold: z.number().int().min(0).max(100),
    min_severity: z.enum(SEVERITIES),
    max_inline_comments: z.number().int().min(0),
    refusal_fallback: z.boolean(),
    review_drafts: z.boolean(),
    max_files: z.number().int().min(1),
    max_diff_chars: z.number().int().min(1000),
    max_context_chars: z.number().int().min(0),
    full_file_max_lines: z.number().int().min(0),
    context_lines: z.number().int().min(0),
    include_paths: z.array(z.string()),
    replace_default_ignores: z.boolean(),
    ignore_paths: z.array(z.string()),
    extra_instructions: z.string(),
  })
  .strict();

export type ReviewConfig = z.infer<typeof ConfigSchema>;

/** Directory holding config/ and prompts/ (the action's checkout). */
export function assetDir(): string {
  return process.env.REVIEWER_ACTION_PATH || process.cwd();
}

export function loadDefaultConfig(): ReviewConfig {
  const file = path.join(assetDir(), "config", "default-config.yml");
  const parsed = ConfigSchema.safeParse(parseYaml(readFileSync(file, "utf8")));
  if (!parsed.success) {
    throw new Error(`Built-in default config is invalid: ${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

export interface InputOverrides {
  model?: string;
  confidenceThreshold?: string;
  ignorePaths?: string;
}

/**
 * Merge order (later wins): built-in defaults -> repo config file -> action inputs.
 * The repo file is validated as a partial config; unknown keys are an error so
 * typos ("confidence_treshold") don't silently fall back to defaults.
 */
export function resolveConfig(
  defaults: ReviewConfig,
  repoYaml: string | null,
  inputs: InputOverrides,
): ReviewConfig {
  let repo: Partial<ReviewConfig> = {};
  if (repoYaml && repoYaml.trim()) {
    let raw: unknown;
    try {
      raw = parseYaml(repoYaml);
    } catch (e) {
      throw new Error(`Could not parse repo config YAML: ${(e as Error).message}`);
    }
    if (raw !== null && raw !== undefined) {
      const parsed = ConfigSchema.partial().safeParse(raw);
      if (!parsed.success) {
        throw new Error(`Invalid repo config: ${z.prettifyError(parsed.error)}`);
      }
      repo = parsed.data;
    }
  }

  const merged: ReviewConfig = { ...defaults, ...stripUndefined(repo) };
  merged.ignore_paths = repo.replace_default_ignores
    ? (repo.ignore_paths ?? [])
    : dedupe([...defaults.ignore_paths, ...(repo.ignore_paths ?? [])]);

  if (inputs.model?.trim()) merged.model = inputs.model.trim();
  if (inputs.confidenceThreshold?.trim()) {
    const n = Number(inputs.confidenceThreshold.trim());
    if (!Number.isInteger(n) || n < 0 || n > 100) {
      throw new Error(
        `confidence-threshold input must be an integer 0-100, got "${inputs.confidenceThreshold}"`,
      );
    }
    merged.confidence_threshold = n;
  }
  if (inputs.ignorePaths?.trim()) {
    merged.ignore_paths = dedupe([...merged.ignore_paths, ...splitList(inputs.ignorePaths)]);
  }

  return ConfigSchema.parse(merged);
}

export function splitList(s: string): string[] {
  return s
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean);
}

const dedupe = (xs: string[]) => [...new Set(xs)];

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
