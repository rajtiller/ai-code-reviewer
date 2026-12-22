// Minimal workflow-command logger. Works on GitHub Actions and Gitea/Forgejo
// Actions (both understand ::warning:: / ::error:: / ::group::).
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";

const escapeData = (s: string) =>
  s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

export const log = {
  info: (msg: string) => console.log(msg),
  debug: (msg: string) => {
    if (process.env.RUNNER_DEBUG === "1" || process.env.ACTIONS_STEP_DEBUG === "true") {
      console.log(`::debug::${escapeData(msg)}`);
    }
  },
  warn: (msg: string) => console.log(`::warning::${escapeData(msg)}`),
  error: (msg: string) => console.log(`::error::${escapeData(msg)}`),
  group: (name: string) => console.log(`::group::${name}`),
  endGroup: () => console.log("::endgroup::"),
  mask: (secret: string) => {
    if (secret) console.log(`::add-mask::${secret}`);
  },
};

export function setOutput(name: string, value: string): void {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  // Heredoc form so multi-line values survive.
  const delim = `ghadelimiter_${randomUUID()}`;
  appendFileSync(file, `${name}<<${delim}\n${value}\n${delim}\n`);
}
