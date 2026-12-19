import { log } from "../logger.js";

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly method: string,
    public readonly url: string,
    public readonly responseBody: string,
  ) {
    super(`${method} ${redact(url)} -> HTTP ${status}: ${responseBody.slice(0, 500)}`);
    this.name = "HttpError";
  }
}

export interface HttpClientOptions {
  baseUrl: string;
  authHeader: string;
  userAgent?: string;
  maxRetries?: number;
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  accept?: string;
  /** Return null instead of throwing on 404. */
  allow404?: boolean;
}

const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);

export class HttpClient {
  private readonly maxRetries: number;
  constructor(private readonly opts: HttpClientOptions) {
    this.maxRetries = opts.maxRetries ?? 3;
  }

  async json<T>(path: string, ro: RequestOptions = {}): Promise<T> {
    const res = await this.request(path, { accept: "application/json", ...ro });
    if (res === null) return null as T;
    const text = await res.text();
    return (text ? JSON.parse(text) : null) as T;
  }

  async text(path: string, ro: RequestOptions = {}): Promise<string | null> {
    const res = await this.request(path, ro);
    return res === null ? null : res.text();
  }

  private async request(path: string, ro: RequestOptions): Promise<Response | null> {
    const url = path.startsWith("http") ? path : `${this.opts.baseUrl.replace(/\/$/, "")}${path}`;
    const method = ro.method ?? "GET";
    const headers: Record<string, string> = {
      Authorization: this.opts.authHeader,
      "User-Agent": this.opts.userAgent ?? "ai-code-reviewer",
    };
    if (ro.accept) headers.Accept = ro.accept;
    if (ro.body !== undefined) headers["Content-Type"] = "application/json";

    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(url, {
          method,
          headers,
          body: ro.body === undefined ? undefined : JSON.stringify(ro.body),
          signal: AbortSignal.timeout(60_000),
        });
      } catch (err) {
        if (attempt < this.maxRetries) {
          await sleep(backoff(attempt));
          log.debug(`Retrying ${method} ${redact(url)} after network error: ${String(err)}`);
          continue;
        }
        throw new Error(`${method} ${redact(url)} failed: ${String(err)}`);
      }

      if (res.ok) return res;
      if (res.status === 404 && ro.allow404) return null;

      // GitHub signals secondary rate limits with 403 + retry-after / x-ratelimit-remaining: 0.
      const rateLimited403 =
        res.status === 403 &&
        (res.headers.get("retry-after") !== null || res.headers.get("x-ratelimit-remaining") === "0");
      // Only retry idempotent requests, or any request that was rejected before processing (429).
      const idempotent = method === "GET" || method === "PATCH";
      if ((RETRYABLE.has(res.status) || rateLimited403) && attempt < this.maxRetries && (idempotent || res.status === 429 || rateLimited403)) {
        const ra = Number(res.headers.get("retry-after"));
        const wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 60_000) : backoff(attempt);
        log.debug(`Retrying ${method} ${redact(url)} after HTTP ${res.status} in ${wait}ms`);
        await res.body?.cancel();
        await sleep(wait);
        continue;
      }
      throw new HttpError(res.status, method, url, await res.text().catch(() => ""));
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const backoff = (attempt: number) => Math.min(1000 * 2 ** attempt + Math.random() * 250, 15_000);
const redact = (url: string) => url.replace(/([?&](?:token|access_token)=)[^&]+/gi, "$1***");

/** Encode each segment of a repo path for use in a URL path. */
export const encodePath = (p: string) => p.split("/").map(encodeURIComponent).join("/");
