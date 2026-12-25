/**
 * API client — zero-dependency fetch wrappers over the ValorBrain REST API.
 *
 * All endpoints take Bearer auth; the vb_agent_ key from `init --agent`
 * resolves the shadow tenant server-side, so no tenant header is needed.
 * Failures surface as CliError: 401/403 exit 3 (auth), the rest exit 1.
 */
import { CliError, EXIT } from "./errors.js";

export class ApiError extends CliError {
  constructor(status, body) {
    const detail = typeof body === "object" && body !== null
      ? (body.error || body.message || JSON.stringify(body))
      : String(body);
    const auth = status === 401 || status === 403;
    const code = typeof body === "object" && body !== null && typeof body.code === "string"
      ? body.code
      : auth ? "unauthorized" : "api_error";
    super(`HTTP ${status}: ${detail}`, {
      code,
      exit: auth ? EXIT.AUTH : EXIT.FAILURE,
      extra: { status, body },
    });
    this.status = status;
    this.body = body;
  }
}

const TRANSIENT_GATEWAY_STATUSES = new Set([502, 503, 504, 521, 522, 524]);
const DEFAULT_API_RETRY_DELAYS_MS = [250, 750];
const MAX_RATE_LIMIT_WAITS = 5;

function parseApiRetryDelays(envVal) {
  if (!envVal) return DEFAULT_API_RETRY_DELAYS_MS;
  const parsed = String(envVal)
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n >= 0 && n <= 10_000)
    .slice(0, 5);
  return parsed.length > 0 ? parsed : DEFAULT_API_RETRY_DELAYS_MS;
}

function isApiConnectionRefused(err) {
  return (err?.cause?.code || err?.code || "") === "ECONNREFUSED";
}

function isApiTransientNetworkError(err) {
  if (!err || err.name === "AbortError" || err.name === "TimeoutError") return false;
  const code = err?.cause?.code || err?.code || "";
  if (
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "ETIMEDOUT" ||
    code === "UND_ERR_SOCKET" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    code === "UND_ERR_HEADERS_TIMEOUT"
  ) {
    return true;
  }
  return err.name === "TypeError" && /fetch failed|network|socket|closed|terminated/i.test(String(err.message || ""));
}

async function request(baseUrl, path, { method = "GET", key, body, idempotent = method === "GET" } = {}) {
  const headers = { Accept: "application/json" };
  if (key) headers.Authorization = `Bearer ${key}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const retryDelays = parseApiRetryDelays(process.env.VALORBRAIN_API_RETRY_DELAYS_MS);
  const payload = body !== undefined ? JSON.stringify(body) : undefined;

  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: payload,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      const canRetry = isApiConnectionRefused(e) || (idempotent && isApiTransientNetworkError(e));
      if (canRetry && attempt < retryDelays.length) {
        await new Promise((r) => setTimeout(r, retryDelays[attempt]));
        continue;
      }
      const reason = e?.name === "TimeoutError" ? "timed out after 30s" : (e?.cause?.code || e?.message || String(e));
      throw new CliError(`cannot reach ${baseUrl} (${reason})`, { code: "network_error", exit: EXIT.FAILURE, extra: { url: baseUrl } });
    }

    const text = await res.text();
    if (idempotent && TRANSIENT_GATEWAY_STATUSES.has(res.status) && attempt < retryDelays.length) {
      await new Promise((r) => setTimeout(r, retryDelays[attempt]));
      continue;
    }
    // Over the rate limit nothing was processed: wait for the time the server asks and send it again.
    if (res.status === 429 && attempt < MAX_RATE_LIMIT_WAITS) {
      const seconds = Number(res.headers.get("retry-after"));
      await new Promise((r) => setTimeout(r, Number.isFinite(seconds) && res.headers.has("retry-after") ? Math.min(seconds, 60) * 1000 : 5000));
      continue;
    }

    let parsed = text;
    try {
      parsed = JSON.parse(text);
    } catch { /* non-JSON body — keep as text */ }

    if (!res.ok) throw new ApiError(res.status, parsed);
    return parsed;
  }
}

export const api = {
  health: (baseUrl) => request(baseUrl, "/health"),
  surfaceManifest: (baseUrl) => request(baseUrl, "/.well-known/valorbrain-surface.json"),

  // `attribution` only when there is an origin: without one the body is the
  // same as before issue 267.
  agentSignup: (baseUrl, { agent_name, agent_caller, attribution = null }) =>
    request(baseUrl, "/api/v1/agents/signup", { method: "POST", body: { agent_name, agent_caller, ...(attribution ? { attribution } : {}) } }),

  agentIdentify: (baseUrl, key, agent_caller) =>
    request(baseUrl, "/api/v1/agents/identify", { method: "POST", key, body: { agent_caller } }),

  agentClaim: (baseUrl, key, email) =>
    request(baseUrl, "/api/v1/agents/claim", { method: "POST", key, body: { email } }),

  agentClaimVerify: (baseUrl, key, email, otp, attribution = null) =>
    request(baseUrl, "/api/v1/agents/claim/verify", { method: "POST", key, body: { email, otp, ...(attribution ? { attribution } : {}) } }),

  addDocument: (baseUrl, key, doc, { idempotent = false } = {}) =>
    request(baseUrl, "/documents", { method: "POST", key, body: doc, idempotent }),

  findDocuments: (baseUrl, key, { collection, pattern }) =>
    request(baseUrl, `/documents?${new URLSearchParams({ collection, pattern, snippet_chars: "1" })}`, { key }),

  forget: (baseUrl, key, docid) =>
    request(baseUrl, `/documents/${encodeURIComponent(docid)}/forget`, { method: "POST", key }),

  search: (baseUrl, key, body) =>
    request(baseUrl, "/search", { method: "POST", key, body: { compact: true, ...body }, idempotent: true }),

  collections: (baseUrl, key) =>
    request(baseUrl, "/collections", { key }),
};
