import Anthropic from "@anthropic-ai/sdk";
import { readFileSync } from "node:fs";
import path from "node:path";
import { assetDir, loadDefaultConfig, resolveConfig, SEVERITIES, type ReviewConfig, type Severity } from "./config.js";
import { buildReviewInput } from "./context.js";
import { collectFingerprints, filterFindings, type PlacedFinding } from "./filter.js";
import { fixFindingsMarkdown, inlineCommentBody, noticeBody, selectFixable, SUMMARY_MARKER, summaryBody } from "./format.js";
import { log, setOutput } from "./logger.js";
import { createPlatform, detectPlatformKind } from "./platform/detect.js";
import { HttpError } from "./platform/http.js";
import type { Platform } from "./platform/types.js";
import { buildUserMessage, ReviewError, runClaudeReview } from "./reviewer.js";

const env = process.env;

async function main(): Promise<number> {
  const failOnError = (env.REVIEWER_FAIL_ON_ERROR ?? "false").trim().toLowerCase() === "true";
  const apiKey = env.ANTHROPIC_API_KEY?.trim() ?? "";
  const token = env.REVIEWER_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() || "";
  log.mask(apiKey);
  log.mask(token);

  // Defaults, so a run that stops early never leaves the auto-fix step guessing.
  setOutput("findings-count", "0");
  setOutput("highest-severity", "none");
  setOutput("fix-count", "0");
  setOutput("fix-findings", "");
  const fixMin = (env.REVIEWER_FIX_MIN_SEVERITY?.trim().toLowerCase() || "medium") as Severity;
  if (!SEVERITIES.includes(fixMin)) {
    log.error(`fix-min-severity must be one of ${SEVERITIES.join(", ")}, got "${env.REVIEWER_FIX_MIN_SEVERITY}"`);
    return failOnError ? 1 : 0;
  }

  if (!token) {
    log.error("No token to talk to the code host. Pass `token` (defaults to github.token).");
    return failOnError ? 1 : 0;
  }

  const platform = createPlatform(detectPlatformKind(env.REVIEWER_PLATFORM ?? "auto"), token);
  log.info(`Platform: ${platform.name} (${platform.repo.owner}/${platform.repo.name})`);

  const prNumber = resolvePrNumber();
  if (!prNumber) {
    log.warn("No pull request number found. Run this on pull_request events or pass `pr-number`.");
    return 0;
  }

  const pr = await platform.getPullRequest(prNumber);
  log.info(`PR #${pr.number}: ${pr.title} (head ${pr.headSha.slice(0, 7)})`);

  const fail = async (title: string, message: string): Promise<number> => {
    log.error(`${title}: ${message}`);
    await upsertSummary(platform, pr.number, noticeBody(title, message, pr.headSha)).catch((e) =>
      log.warn(`Could not post the failure notice: ${(e as Error).message}`),
    );
    return failOnError ? 1 : 0;
  };

  if (!apiKey) {
    return fail(
      "Review not run",
      "ANTHROPIC_API_KEY is empty. Add it as a repository or organization secret. Note that workflows triggered from forks do not receive secrets.",
    );
  }

  // Config is read from the BASE commit: a PR must not be able to weaken its own review.
  let cfg: ReviewConfig;
  const configPath = env.REVIEWER_CONFIG_PATH?.trim() || ".ai-reviewer.yml";
  try {
    const repoYaml = await platform.getFileContent(configPath, pr.baseSha);
    if (repoYaml !== null) log.info(`Using ${configPath} from base commit ${pr.baseSha.slice(0, 7)}`);
    cfg = resolveConfig(loadDefaultConfig(), repoYaml, {
      model: env.REVIEWER_MODEL,
      confidenceThreshold: env.REVIEWER_CONFIDENCE_THRESHOLD,
      ignorePaths: env.REVIEWER_IGNORE_PATHS,
    });
  } catch (e) {
    return fail("Reviewer configuration error", (e as Error).message);
  }

  if (pr.draft && !cfg.review_drafts) {
    log.info("Draft PR: skipping (set review_drafts: true to review drafts).");
    return 0;
  }

  log.group("Collecting changes");
  const changed = await platform.listChangedFiles(pr.number);
  const input = await buildReviewInput(platform, pr, changed, cfg);
  log.info(
    `${changed.length} changed, ${input.files.length} to review, ${input.skipped.length} skipped, ${input.ignoredCount} ignored; context for ${input.context.length} file(s)`,
  );
  log.endGroup();

  if (input.files.length === 0) {
    await upsertSummary(
      platform,
      pr.number,
      noticeBody(
        "Nothing to review",
        input.skipped.length
          ? `No changed file could be reviewed:\n\n${input.skipped.map((s) => `- \`${s.path}\`: ${s.reason}`).join("\n")}`
          : "Every changed file matches the ignore rules.",
        pr.headSha,
      ),
    );
    return 0;
  }

  const systemPrompt = readFileSync(path.join(assetDir(), "prompts", "system.md"), "utf8");
  const userMessage = buildUserMessage(pr, input, cfg);
  log.info(`Prompt size: ${userMessage.length.toLocaleString()} characters. Asking ${cfg.model} (effort ${cfg.effort})…`);

  const client = new Anthropic({ apiKey, maxRetries: 4, timeout: 20 * 60 * 1000 });
  let result;
  try {
    result = await runClaudeReview(client, cfg, systemPrompt, userMessage);
  } catch (e) {
    const msg = e instanceof ReviewError ? e.message : String(e);
    return fail("Review failed", msg);
  }
  log.info(
    `Tokens: ${result.usage.input} in (+${result.usage.cacheRead} cached, +${result.usage.cacheWrite} cache write), ${result.usage.output} out. Raw findings: ${result.review.findings.length}`,
  );

  const existing = collectFingerprints(await platform.listReviewCommentBodies(pr.number));
  const filtered = filterFindings(result.review.findings, input.files, cfg, existing);
  const inline = filtered.kept.filter((f) => f.inline);
  log.info(
    `Kept ${filtered.kept.length} (inline ${inline.length}); hidden: ${filtered.belowThreshold} below threshold, ${filtered.belowSeverity} below severity, ${filtered.unknownPath} unknown path, ${filtered.duplicates} duplicate`,
  );

  if (inline.length) await postInline(platform, pr.number, pr.headSha, inline);

  await upsertSummary(
    platform,
    pr.number,
    summaryBody({
      platform: platform.name,
      webBaseUrl: platform.webBaseUrl,
      headSha: pr.headSha,
      model: result.model,
      threshold: cfg.confidence_threshold,
      overview: result.review.summary,
      filtered,
      reviewedCount: input.files.length,
      skipped: input.skipped,
      ignoredCount: input.ignoredCount,
    }),
  );

  setOutput("findings-count", String(filtered.kept.length));
  setOutput("highest-severity", filtered.kept[0]?.severity ?? "none");
  const fixable = selectFixable(filtered.kept, fixMin);
  setOutput("fix-count", String(fixable.length));
  setOutput("fix-findings", fixFindingsMarkdown(fixable));
  log.info(`Review posted. ${fixable.length} finding(s) at or above "${fixMin}" are available to the auto-fix step.`);
  return 0;
}

async function postInline(platform: Platform, n: number, sha: string, findings: PlacedFinding[]): Promise<void> {
  const comments = findings.map((f) => ({
    path: f.path,
    line: f.anchor!.line,
    startLine: f.anchor!.startLine,
    body: inlineCommentBody(f),
  }));
  const body = `AI code review: ${findings.length} new finding${findings.length === 1 ? "" : "s"} commented inline. See the summary comment for the full list.`;
  try {
    await platform.createCommentReview(n, sha, body, comments);
  } catch (e) {
    // Usually a line the host considers outside the diff. Keep the findings in the summary.
    const status = e instanceof HttpError ? e.status : undefined;
    log.warn(`Posting inline comments failed${status ? ` (HTTP ${status})` : ""}; listing them in the summary instead. ${(e as Error).message}`);
    for (const f of findings) {
      f.inline = false;
      f.anchor = null;
    }
  }
}

async function upsertSummary(platform: Platform, n: number, body: string): Promise<void> {
  const comments = await platform.listIssueComments(n);
  const mine = comments.find((c) => c.body.startsWith(SUMMARY_MARKER));
  if (mine) await platform.updateIssueComment(mine.id, body);
  else await platform.createIssueComment(n, body);
}

function resolvePrNumber(): number | null {
  const explicit = env.REVIEWER_PR_NUMBER?.trim();
  if (explicit) {
    const n = Number(explicit);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`pr-number must be a positive integer, got "${explicit}"`);
    return n;
  }
  const eventPath = env.GITHUB_EVENT_PATH;
  if (!eventPath) return null;
  try {
    const ev = JSON.parse(readFileSync(eventPath, "utf8"));
    const n = ev?.pull_request?.number ?? (ev?.issue?.pull_request ? ev.issue.number : undefined) ?? ev?.number;
    return Number.isInteger(n) ? n : null;
  } catch {
    return null;
  }
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    log.error(`ai-code-reviewer crashed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    const failOnError = (env.REVIEWER_FAIL_ON_ERROR ?? "false").trim().toLowerCase() === "true";
    process.exit(failOnError ? 1 : 0);
  });
