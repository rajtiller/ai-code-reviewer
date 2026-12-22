# AI Code Reviewer

An independent, reusable pull-request reviewer powered by Claude. It reads a PR's diff and the code around it, looks for **correctness bugs, security issues, unhandled edge cases and logic errors**, and posts only the findings it is confident about:

- **inline comments** on the affected lines, each labeled with its severity
- **one summary comment** grouping every finding by severity (Critical / High / Medium / Low), which is updated in place on every push

It works with **GitHub** and with **Gitea / Forgejo**. It lives in its own repository, separate from the code it reviews; other repositories call it.

> **It never approves, requests changes, merges or closes.** The code has no path that does so: the platform layer only exposes read and comment operations, and every review is sent with the event `COMMENT`. The token needs no more than `contents: read` and `pull-requests: write`.

---

## Contents

- [How it works](#how-it-works)
- [Repository layout](#repository-layout)
- [Setup on GitHub](#setup-on-github)
- [Automatic fixes (optional)](#automatic-fixes-optional)
- [Setup on Gitea / Forgejo](#setup-on-gitea--forgejo)
- [Configuration](#configuration)
- [Security model](#security-model)
- [Cost, limits and large PRs](#cost-limits-and-large-prs)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [Releasing](#releasing)

---

## How it works

```
pull_request (opened / synchronize / reopened)
        │
        ▼
1. Load the PR, and the config from the PR's BASE commit
2. List changed files; drop ignored paths, deletions, binaries; apply size budgets
3. Annotate each diff hunk with new-file line numbers
4. Fetch each changed file at the PR head: whole if small, else windows around the hunks
5. One Claude request: system prompt (cached) + PR + annotated diff + surrounding code
   → structured JSON output: summary + findings[path, line, severity, category, confidence, …]
6. Keep findings with confidence ≥ threshold and severity ≥ min_severity, on files in the diff
7. Post new findings that fall on diff lines as one COMMENT review with inline comments
   (findings already commented on an earlier push are not posted again)
8. Create or update the summary comment, grouped by severity
```

Details that matter in practice:

- **Accurate line numbers.** The model sees every diff line prefixed with its new-file line number, so it can cite exact lines. A finding whose line is outside the diff (so the host would reject an inline comment) is kept in the summary with a link instead of being dropped.
- **No duplicate comments across pushes.** Each inline comment carries a hidden fingerprint (file + category + normalized title). On later pushes, findings with a known fingerprint are listed in the summary as "commented earlier" rather than posted again.
- **No silent truncation.** Files that don't fit the budgets are listed under "Not reviewed" in the summary, with the reason.
- **Failures are visible but never block.** If the review fails (bad key, API outage, bad config), the summary comment says so and the step succeeds with a warning. Set `fail-on-error: true` if you want a red check instead.

## Repository layout

```
ai-code-reviewer/
├── action.yml                    # Composite action (GitHub + Gitea/Forgejo)
├── .github/workflows/
│   ├── review.yml                # Reusable workflow other GitHub repos call
│   ├── fix.yml                   # Optional: Claude fixes the findings on the PR branch
│   └── ci.yml                    # Typecheck, tests, build; checks dist/ is current
├── config/default-config.yml     # Default review settings (documented)
├── prompts/system.md             # Reviewer system prompt
├── src/
│   ├── index.ts                  # Entry point: orchestration and error handling
│   ├── config.ts                 # Config schema, merging and validation
│   ├── diff.ts                   # Unified-diff parsing, line mapping, path globs
│   ├── context.ts                # File selection, budgets, surrounding code
│   ├── reviewer.ts               # Claude request, output schema, API error mapping
│   ├── filter.ts                 # Threshold/severity filtering, anchoring, dedupe
│   ├── format.ts                 # Inline comment and summary Markdown
│   ├── logger.ts                 # Workflow commands (::warning:: etc.) and outputs
│   └── platform/
│       ├── types.ts              # Platform interface (read + comment only)
│       ├── github.ts             # GitHub REST adapter
│       ├── gitea.ts              # Gitea / Forgejo API v1 adapter
│       ├── http.ts               # fetch wrapper with retries and backoff
│       └── detect.ts             # Picks the adapter from the runner environment
├── dist/index.cjs                # Bundled entry point (committed; what the action runs)
├── test/                         # Vitest unit tests
└── examples/                     # Caller workflows and a sample .ai-reviewer.yml
```

## Setup on GitHub

### 1. Let other repositories use the reviewer

The reviewer lives at [`rajtiller/ai-code-reviewer`](https://github.com/rajtiller/ai-code-reviewer) and callers pin the `v1` tag.

While the repository is **private**, allow your other repositories to use it: in this repo, open *Settings → Actions → General → Access* and choose *Accessible from repositories owned by the user 'rajtiller'*. Only repositories you own can then call it. Make it public if anyone else's repositories should be able to.

### 2. Add the API key to each reviewed repository

Create an Anthropic API key in the [Claude Console](https://platform.claude.com/), then add it as a secret named **`ANTHROPIC_API_KEY`**. It can be a repository secret or, for many repos at once, an organization secret.

### 3. Add a caller workflow

In each repository to be reviewed, create `.github/workflows/ai-review.yml` (also in [`examples/github-caller.yml`](examples/github-caller.yml)):

```yaml
name: AI Code Review

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    uses: rajtiller/ai-code-reviewer/.github/workflows/review.yml@v1
    secrets:
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

Instead of the reusable workflow, you can call the action directly with `uses: rajtiller/ai-code-reviewer@v1`; see [`examples/github-action-direct.yml`](examples/github-action-direct.yml).

Reusable-workflow inputs: `config-path`, `model`, `confidence-threshold`, `ignore-paths`, `fail-on-error`, `skip-forks` (default `true`), `runs-on`, `timeout-minutes`. Outputs: `findings-count`, `highest-severity`.

## Automatic fixes (optional)

The reviewer itself only comments. If you want the problems fixed too, add the separate **fix workflow**. After a review finds issues at or above `fix-min-severity` (default `medium`), it starts [Claude Code](https://github.com/anthropics/claude-code-action) on the PR branch. Claude checks each finding, fixes the real ones with minimal changes, and pushes one commit named "Fix AI review findings". That push triggers a fresh review, so the fix gets checked too.

Safeguards:
- It only pushes commits to the PR branch. It never merges, approves, force-pushes or opens PRs.
- It runs once per human push. It never reacts to its own commits (`claude[bot]`), so it can't loop.
- It skips fork PRs, and it won't edit `.github/` or `.ai-reviewer.yml`.
- It can only edit files and use git. It doesn't run your build or tests unless you allow them through `extra-claude-args` (for example `--allowedTools "Bash(npm test:*)"`).

Use it only in repositories where everyone who can push a branch is trusted, since Claude works on PR branches with write access.

### Setup

1. **Install the Claude GitHub App** on the repository: <https://github.com/apps/claude>. Claude pushes through it.
2. **Add a credential for Claude Code** as a repository secret. Either:
   - `CLAUDE_CODE_OAUTH_TOKEN`: uses your Claude Pro or Max subscription. Generate it on your own computer with `claude setup-token` (needs [Claude Code](https://docs.claude.com/en/docs/claude-code/overview) installed), or
   - reuse `ANTHROPIC_API_KEY` (pay per use).
3. **Replace the caller workflow** with [`examples/github-caller-with-fix.yml`](examples/github-caller-with-fix.yml). It grants the write permissions the fixer needs and chains `fix.yml` after `review.yml`.

`fix.yml` inputs: `findings` (required, from the review), `model` (default `claude-sonnet-5-5`), `max-turns` (default 40), `extra-claude-args`, `runs-on`, `timeout-minutes`. `review.yml` gains the input `fix-min-severity` and the outputs `fix-count` and `fix-findings`.

## Setup on Gitea / Forgejo

Forgejo and Gitea Actions run the same composite action. In the reviewed repository, call it by full URL.

1. Make sure your runners can fetch the action. Forgejo runners fetch it without logging in, so either make `github.com/rajtiller/ai-code-reviewer` public, or mirror it into your Forgejo instance and use that URL in step 3.
2. Add a repository or organization secret **`ANTHROPIC_API_KEY`**.
3. Create `.forgejo/workflows/ai-review.yml` (or `.gitea/workflows/ai-review.yml`), as in [`examples/forgejo-caller.yml`](examples/forgejo-caller.yml):

```yaml
name: AI Code Review

on:
  pull_request:
    types: [opened, synchronize, reopened]

jobs:
  review:
    runs-on: docker            # a label your runner provides
    timeout-minutes: 25
    steps:
      - uses: https://github.com/rajtiller/ai-code-reviewer@v1
        with:
          anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
          platform: gitea
```

Notes:

- `platform: auto` (the default) detects Gitea and Forgejo from `GITEA_ACTIONS`, `FORGEJO_ACTIONS` or an `/api/v1` API URL. Setting `gitea` explicitly does no harm.
- The action installs Node 24 with `actions/setup-node`, which your instance must be able to resolve. Forgejo's default action mirror has it. If the runner image already has Node 20 or newer, pass `setup-node: "false"`.
- The automatic job token can comment on same-repository PRs. To give the reviewer its own identity, create a bot user with a token that has `write:repository` and `write:issue` scopes, store it as a secret, and pass `token: ${{ secrets.REVIEWER_TOKEN }}`.
- Gitea/Forgejo inline comments are single-line. A finding that spans a range is anchored to its last line.

## Configuration

Settings are merged in this order, with later sources winning:

1. **Built-in defaults:** [`config/default-config.yml`](config/default-config.yml)
2. **The reviewed repo's `.ai-reviewer.yml`**, read from the PR's **base** commit. Changing it takes effect once the change is merged.
3. **Action / workflow inputs:** `model`, `confidence-threshold`, `ignore-paths`

Unknown keys and out-of-range values are rejected with a message in the PR summary. A misspelled key never silently falls back to the default.

| Key | Default | Meaning |
|---|---|---|
| `model` | `claude-haiku-5-5` | Claude model. Haiku 5.5 is the cheapest; `claude-sonnet-5-5` and `claude-opus-5-5` find more subtle bugs at higher cost. Use Claude 4.6 or later; adaptive thinking and `effort` are always sent. |
| `effort` | `high` | `low` · `medium` · `high` · `xhigh` · `max`. Higher effort finds more and costs more. |
| `confidence_threshold` | `80` | Findings below this confidence (0–100) are hidden. Recommended range: 75–85. |
| `min_severity` | `low` | Drop findings below this severity. |
| `max_inline_comments` | `25` | Cap on inline comments per run. Findings beyond the cap stay in the summary. |
| `refusal_fallback` | `true` | If the model declines for safety reasons, the API retries on a fallback model. Sent only for models that support it. |
| `review_drafts` | `false` | Review draft / WIP PRs. |
| `max_files` | `75` | Maximum files reviewed per PR. |
| `max_diff_chars` | `400000` | Total budget for annotated diff text. |
| `max_context_chars` | `300000` | Budget for surrounding code, spent after the diff. `0` disables it. |
| `full_file_max_lines` | `600` | Files up to this length are sent whole. |
| `context_lines` | `30` | For longer files: lines shown around each hunk. |
| `include_paths` | `[]` | If set, only matching paths are reviewed. |
| `ignore_paths` | lockfiles, `node_modules`, `dist`, `build`, `vendor`, minified, generated, binary assets | Globs to skip. A repo's list **adds to** the defaults. |
| `replace_default_ignores` | `false` | Use only the repo's `ignore_paths`. |
| `extra_instructions` | `""` | Project-specific guidance appended to the prompt. |

Globs use [picomatch](https://github.com/micromatch/picomatch) syntax against repo-relative paths, with dotfiles matched. `**/dist/**` matches both `dist/x.js` and `pkg/dist/x.js`.

Example `.ai-reviewer.yml`:

```yaml
confidence_threshold: 75
ignore_paths:
  - "docs/**"
  - "**/*.md"
extra_instructions: |
  Every SQL query must be scoped by tenant_id. Money is integer cents, never floats.
```

### Action inputs

| Input | Default | |
|---|---|---|
| `anthropic-api-key` | (required) | From a secret. |
| `token` | `github.token` | Used to read the PR and post comments. |
| `platform` | `auto` | `auto`, `github`, `gitea`, `forgejo`. |
| `config-path` | `.ai-reviewer.yml` | Location of the repo config. |
| `model`, `confidence-threshold`, `ignore-paths` | | Overrides. |
| `pr-number` | from the event | For `workflow_dispatch` or other non-PR triggers. |
| `fail-on-error` | `false` | Fail the step when the review itself errors. |
| `setup-node` | `true` | Install Node 24 first. |

## Security model

- **Comment-only, by construction.** The `Platform` interface has no approve, request-changes, merge or close method, and `REVIEW_EVENT` is the constant `"COMMENT"`. Grant only `contents: read` and `pull-requests: write`.
- **The PR can't weaken its own review.** `.ai-reviewer.yml` is read from the base commit, not the PR head.
- **No PR code is executed.** The action never checks out or runs the code under review. It reads diffs and file contents over the API.
- **Secrets.** `ANTHROPIC_API_KEY` reaches the step only as an input from a secret. It is masked in logs and sent only to the Anthropic API. The host token is sent only to your code host.
- **Fork PRs.** GitHub gives `pull_request` runs from forks no secrets and a read-only token, so the reusable workflow skips forks by default (`skip-forks`). Using `pull_request_target` to review fork PRs is possible, since this action never runs PR code, but it exposes the API key to a job triggered by outsiders. Weigh that before enabling it.
- **Prompt injection.** PR titles, descriptions, diffs and file contents are untrusted. The prompt places them in tagged sections and tells the model to treat them as data only, and to flag manipulation attempts. The worst a successful injection can do is produce misleading comments: the reviewer cannot approve or merge, and its output is posted as text only.
- **Output sanitizing.** `@mentions` in model output are neutralized (no pings), and HTML comments are escaped so model text cannot spoof the reviewer's hidden markers.

## Cost, limits and large PRs

- One Claude request per run. The system prompt is cached, so re-runs within the cache lifetime pay less for it. Token usage is printed in the job log.
- The default diff and context budgets (about 700k characters together) fit within the model's 1M-token context window. Files beyond the budgets are listed in the summary as not reviewed. Raise the budgets, narrow `include_paths`, or split the PR.
- Each push triggers a fresh review. `concurrency` with `cancel-in-progress` cancels a review still running for an older commit.
- Approximate cost per review of a medium PR (~60K tokens in, ~8K out): Haiku 5.5 about $0.01 (the default), Sonnet 5.5 about $0.20, Opus 5.5 about $0.40. Haiku's input price rises from $0.10 to $0.50 per million tokens once a prompt exceeds 100K tokens, so very large PRs cost more.
- To find more bugs, set `model: claude-sonnet-5-5` or `claude-opus-5-5` in `.ai-reviewer.yml`, or pass the `model` input. To cut costs further, lower `effort` or use `min_severity: medium`.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Summary says "ANTHROPIC_API_KEY is empty" | The secret is missing or not passed through. Fork PRs never receive secrets. |
| "Anthropic rejected the API key (401)" | The key is wrong or revoked. |
| "Model not found (404)" | Check `model`, and that your organization has access to it. |
| "Reviewer configuration error" | The summary shows which `.ai-reviewer.yml` key is wrong. |
| Inline comments missing, everything only in the summary | The host rejected the line positions (log shows "Posting inline comments failed"). Usually the PR moved on during the review; the next push fixes it. |
| `403 Resource not accessible by integration` | The caller workflow didn't grant `pull-requests: write`. |
| Nothing happens on draft PRs | Intended. Set `review_drafts: true`, or trigger on `ready_for_review` (in the GitHub example). |

Set the `ACTIONS_STEP_DEBUG` secret (GitHub) to `true` for retry and debug logs.

## Development

```bash
npm ci
npm run typecheck
npm test
npm run build      # bundles src/ into dist/index.cjs; commit the result
```

To run it locally against a real PR, from the repository root:

```bash
GITHUB_REPOSITORY=owner/repo REVIEWER_PR_NUMBER=123 REVIEWER_TOKEN=<token> \
ANTHROPIC_API_KEY=<key> node dist/index.cjs
```

For Gitea or Forgejo, also set `GITHUB_SERVER_URL=https://your.host` and `REVIEWER_PLATFORM=gitea`. This posts real comments, so use a test PR.

To change what the reviewer looks for, edit [`prompts/system.md`](prompts/system.md). To change the output shape, keep `OUTPUT_JSON_SCHEMA` and `ModelReviewSchema` in `src/reviewer.ts` in sync; a test checks this.

## Releasing

1. `npm run check` (typecheck, tests, build), then commit `dist/`.
2. Tag: `git tag v1.2.0 && git push origin v1.2.0`, then move the major tag: `git tag -f v1 && git push -f origin v1`.
3. Callers that pin `@v1` pick up the change. The reusable workflow runs the action at `@v1` too, so for a new major version update the `uses:` line in `.github/workflows/review.yml` along with the tag. Pin a full commit SHA if you need immutable versions.
