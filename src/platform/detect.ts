import { GiteaPlatform } from "./gitea.js";
import { GitHubPlatform } from "./github.js";
import type { Platform } from "./types.js";

export function detectPlatformKind(requested: string, env: NodeJS.ProcessEnv = process.env): "github" | "gitea" {
  const r = requested.trim().toLowerCase();
  if (r === "github") return "github";
  if (r === "gitea" || r === "forgejo") return "gitea";
  if (r && r !== "auto") throw new Error(`Unknown platform "${requested}" (expected auto, github, gitea or forgejo)`);
  if (env.GITEA_ACTIONS === "true" || env.FORGEJO_ACTIONS === "true") return "gitea";
  const api = env.GITHUB_API_URL ?? "";
  if (/\/api\/v1\/?$/.test(api)) return "gitea";
  return "github";
}

export function createPlatform(kind: "github" | "gitea", token: string, env: NodeJS.ProcessEnv = process.env): Platform {
  const repoFull = env.GITHUB_REPOSITORY;
  if (!repoFull || !repoFull.includes("/")) {
    throw new Error("GITHUB_REPOSITORY is not set (expected owner/name). Is this running inside Actions?");
  }
  const [owner, name] = repoFull.split("/", 2) as [string, string];
  const server = (env.GITHUB_SERVER_URL ?? "https://github.com").replace(/\/$/, "");
  const webBase = `${server}/${owner}/${name}`;

  if (kind === "github") {
    const api = env.GITHUB_API_URL ?? "https://api.github.com";
    return new GitHubPlatform(api, token, { owner, name }, webBase);
  }
  const api = env.GITHUB_API_URL && /\/api\/v1\/?$/.test(env.GITHUB_API_URL) ? env.GITHUB_API_URL : `${server}/api/v1`;
  return new GiteaPlatform(api, token, { owner, name }, webBase);
}
