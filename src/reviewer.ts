import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { SEVERITIES, type ReviewConfig } from "./config.js";
import type { ReviewInput } from "./context.js";
import { log } from "./logger.js";
import type { PullRequestInfo } from "./platform/types.js";

export const CATEGORIES = [
  "correctness",
  "security",
  "edge-case",
  "logic",
  "concurrency",
  "error-handling",
  "performance",
  "other",
] as const;

export const FindingSchema = z.object({
  path: z.string().min(1),
  line: z.number().int(),
  end_line: z.number().int().nullable(),
  severity: z.enum(SEVERITIES),
  category: z.enum(CATEGORIES),
  confidence: z.number(),
  title: z.string().min(1),
  explanation: z.string().min(1),
  suggestion: z.string().nullable(),
});
export type Finding = z.infer<typeof FindingSchema>;

export const ModelReviewSchema = z.object({
  summary: z.string(),
  findings: z.array(FindingSchema),
});
export type ModelReview = z.infer<typeof ModelReviewSchema>;

/** JSON schema sent to the API as the structured-output format (kept in sync with ModelReviewSchema). */
export const OUTPUT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "findings"],
  properties: {
    summary: {
      type: "string",
      description: "2-4 sentences: overall assessment of the change and its main risks. No praise, no restating the diff.",
    },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "line", "end_line", "severity", "category", "confidence", "title", "explanation", "suggestion"],
        properties: {
          path: { type: "string" },
          line: { type: "integer", description: "New-file line number where the problem is." },
          end_line: { type: ["integer", "null"], description: "Last line of a multi-line range, or null." },
          severity: { type: "string", enum: [...SEVERITIES] },
          category: { type: "string", enum: [...CATEGORIES] },
          confidence: { type: "integer", description: "0-100" },
          title: { type: "string" },
          explanation: { type: "string" },
          suggestion: { type: ["string", "null"] },
        },
      },
    },
  },
} as const;

/** Models that accept the server-side `fallbacks` parameter. */
const FALLBACK_MODELS = /^claude-(opus-5|opus-5-5|sonnet-5-5|fable-5-1|fable-5-2|mythos-5-1|mythos-5-2)$/;
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

/** An error whose message is safe and useful to show on the PR. */
export class ReviewError extends Error {
  constructor(message: string, readonly retryable = false) {
    super(message);
    this.name = "ReviewError";
  }
}

export function buildUserMessage(pr: PullRequestInfo, input: ReviewInput, cfg: ReviewConfig): string {
  const parts: string[] = [];
  const description = pr.body.length > 8000 ? `${pr.body.slice(0, 8000)}\n[description truncated at 8000 characters]` : pr.body;
  parts.push(
    `<pull_request>\nTitle: ${pr.title}\nAuthor: ${pr.author}\nBase branch: ${pr.baseRef}\nHead branch: ${pr.headRef}\n\nDescription:\n${description || "(none)"}\n</pull_request>`,
  );
  if (cfg.extra_instructions.trim()) {
    parts.push(`<repository_review_guidelines>\n${cfg.extra_instructions.trim()}\n</repository_review_guidelines>`);
  }

  const diff = input.files
    .map((f) => {
      const head =
        f.status === "renamed" && f.previousPath ? `${f.path} (renamed from ${f.previousPath})` : `${f.path} (${f.status})`;
      return `<file path="${escapeAttr(f.path)}">\n# ${head}\n${f.annotated}\n</file>`;
    })
    .join("\n");
  parts.push(`<diff>\n${diff}\n</diff>`);

  if (input.context.length) {
    const ctx = input.context
      .map((c) => `<file path="${escapeAttr(c.path)}" ${c.whole ? 'scope="whole file"' : 'scope="around changes"'}>\n${c.text}\n</file>`)
      .join("\n");
    parts.push(`<surrounding_code>\nCurrent contents of the changed files at the PR head:\n${ctx}\n</surrounding_code>`);
  }

  const notes: string[] = [];
  if (input.skipped.length) {
    notes.push(`These changed files are NOT shown and must not be reviewed: ${input.skipped.map((s) => s.path).join(", ")}.`);
  }
  if (input.contextOmitted.length) {
    notes.push(`Surrounding code was not available for: ${input.contextOmitted.join(", ")}.`);
  }
  if (notes.length) parts.push(`<notes>\n${notes.join("\n")}\n</notes>`);

  parts.push(
    "Review the diff above. Report only real defects introduced or made reachable by this change, with honest confidence scores. Return an empty findings list if there are none.",
  );
  return parts.join("\n\n");
}

const escapeAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

export interface ReviewResult {
  review: ModelReview;
  model: string;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export async function runClaudeReview(
  client: Anthropic,
  cfg: ReviewConfig,
  systemPrompt: string,
  userMessage: string,
): Promise<ReviewResult> {
  // One retry for a malformed or invalid response; transport-level retries
  // (429, 5xx, connection errors) are handled inside the SDK.
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await callOnce(client, cfg, systemPrompt, userMessage);
    } catch (e) {
      lastErr = e;
      if (e instanceof ReviewError && e.retryable && attempt === 0) {
        log.warn(`${e.message} Retrying once.`);
        continue;
      }
      throw toReviewError(e);
    }
  }
  throw toReviewError(lastErr);
}

async function callOnce(
  client: Anthropic,
  cfg: ReviewConfig,
  systemPrompt: string,
  userMessage: string,
): Promise<ReviewResult> {
  const useFallback = cfg.refusal_fallback && FALLBACK_MODELS.test(cfg.model);
  const stream = client.beta.messages.stream({
    model: cfg.model,
    // Streaming keeps long reviews clear of HTTP timeouts; thinking tokens count toward this cap.
    max_tokens: 64000,
    thinking: { type: "adaptive" },
    output_config: {
      effort: cfg.effort,
      format: { type: "json_schema", schema: OUTPUT_JSON_SCHEMA as unknown as Record<string, unknown> },
    },
    // The system prompt is identical across runs, so cache it.
    system: [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: userMessage }],
    ...(useFallback ? { betas: [FALLBACK_BETA], fallbacks: "default" as const } : {}),
  });
  const msg = await stream.finalMessage();

  if (msg.stop_reason === "refusal") {
    const category = msg.stop_details && "category" in msg.stop_details ? msg.stop_details.category : null;
    throw new ReviewError(`The model declined to review this PR${category ? ` (category: ${category})` : ""}.`);
  }
  if (msg.stop_reason === "max_tokens") {
    throw new ReviewError("The model's response hit the output token limit before finishing.", true);
  }

  const text = msg.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ReviewError("The model returned output that is not valid JSON.", true);
  }
  const parsed = ModelReviewSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ReviewError(`The model's output did not match the expected schema: ${z.prettifyError(parsed.error)}`, true);
  }

  if (msg.model !== cfg.model) log.info(`Review was served by fallback model ${msg.model}.`);
  const u = msg.usage;
  return {
    review: parsed.data,
    model: msg.model,
    usage: {
      input: u.input_tokens,
      output: u.output_tokens,
      cacheRead: u.cache_read_input_tokens ?? 0,
      cacheWrite: u.cache_creation_input_tokens ?? 0,
    },
  };
}

/** Map SDK errors (most specific first) to messages that are safe to post on a PR. */
export function toReviewError(e: unknown): ReviewError {
  if (e instanceof ReviewError) return e;
  if (e instanceof Anthropic.AuthenticationError) {
    return new ReviewError("Anthropic rejected the API key (401). Check the ANTHROPIC_API_KEY secret.");
  }
  if (e instanceof Anthropic.PermissionDeniedError) {
    return new ReviewError("The API key is not allowed to use this model or feature (403).");
  }
  if (e instanceof Anthropic.NotFoundError) {
    return new ReviewError("Model not found (404). Check `model` in the reviewer config.");
  }
  if (e instanceof Anthropic.ContentTooLargeError) {
    return new ReviewError("The review request was too large (413). Lower max_diff_chars / max_context_chars.");
  }
  if (e instanceof Anthropic.BadRequestError) {
    return new ReviewError(`The API rejected the request (400): ${e.message}`);
  }
  if (e instanceof Anthropic.RateLimitError) {
    return new ReviewError("Rate limited by the Anthropic API (429) after retries. Re-run the job later.");
  }
  if (e instanceof Anthropic.OverloadedError || e instanceof Anthropic.InternalServerError) {
    return new ReviewError(`The Anthropic API is temporarily unavailable (${e.status}). Re-run the job later.`);
  }
  if (e instanceof Anthropic.APIConnectionError) {
    return new ReviewError("Could not reach the Anthropic API (network error or timeout).");
  }
  if (e instanceof Anthropic.APIError) {
    return new ReviewError(`Anthropic API error${e.status ? ` (${e.status})` : ""}: ${e.message}`);
  }
  return new ReviewError(`Unexpected error during review: ${e instanceof Error ? e.message : String(e)}`);
}
