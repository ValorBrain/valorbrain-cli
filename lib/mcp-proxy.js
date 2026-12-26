/**
 * `mcp` — stdio ⇄ streamable-HTTP proxy for the ValorBrain MCP endpoint.
 *
 * Lets MCP clients that only speak stdio (most of them) reach the hosted
 * server at mcpbrain.valor.digital/mcp without local setup:
 *
 *   valorbrain mcp                     # mcp_token saved by `init --agent`
 *   valorbrain mcp --token vbm_…       # or VALORBRAIN_MCP_TOKEN in the env
 *                                      # (VALORBRAIN_TOKEN, deprecated, if vbm_)
 *
 * The MCP host accepts vbm_ tokens only. The REST key (vb_agent_) is never
 * sent here: the server would refuse it (401 wrong_credential_type) and some
 * clients hang on a failed handshake, so it is refused locally instead.
 *
 * Protocol notes (streamable HTTP):
 *   - every stdin line is a JSON-RPC message → one POST
 *   - responses may come as application/json or text/event-stream; both are
 *     unwrapped back into newline-delimited JSON-RPC on stdout
 *   - the server may hand out `mcp-session-id` on initialize; it is echoed
 *     on every subsequent request
 *   - notifications (no `id`) are POSTed and produce no stdout output
 *   - a non-2xx answer that is not itself JSON-RPC becomes a JSON-RPC error
 *     carrying the request id, so the client fails fast instead of waiting
 */
import { readFileSync } from "node:fs";
import { resolveMcpUrl, resolveMcpToken, isMcpToken, loadConfig, withMcpProfile } from "./config.js";
import { authError } from "./errors.js";

const TRANSIENT_GATEWAY_STATUSES = new Set([502, 503, 504, 521, 522, 524]);
const SAFE_PROTOCOL_METHODS = new Set([
  "initialize",
  "ping",
  "tools/list",
  "resources/list",
  "resources/read",
  "resources/templates/list",
  "prompts/list",
  "prompts/get",
  "notifications/initialized",
]);
// Conservative fallback for clients that invoke read-only tools before tools/list.
// Once tools/list passes through the proxy, server-declared MCP tool annotations
// (readOnlyHint / idempotentHint) become authoritative for all tools.
const FALLBACK_READONLY_TOOLS = new Set([
  "memory_prepare",
  "memory_retrieve",
  "memory_recent",
  "memory_grep",
  "working_context",
  "get",
  "multi_get",
  "entity_cards",
  "episodes",
  "list_lessons",
  "keyed_facts_as_of",
  "whoami",
  "memory_health",
  "acl_me",
  "notifications",
  "team_inbox",
  "team_briefing",
  "team_roster",
]);
const DEFAULT_RETRY_DELAYS_MS = [250, 700, 1500];

/**
 * Records which tools from a tools/list result are safe to replay. A tool whose
 * server entry declares readOnlyHint/idempotentHint follows that declaration;
 * a tool listed without annotations (the default /mcp profile annotates none)
 * keeps the conservative fallback, so a 502 on memory_retrieve is still
 * retried after tools/list instead of never.
 */
export function learnSafeTools(tools, safeTools) {
  for (const t of tools) {
    if (typeof t?.name !== "string" || !t.name) continue;
    const a = t.annotations;
    const declared = a && typeof a === "object" &&
      (typeof a.readOnlyHint === "boolean" || typeof a.idempotentHint === "boolean");
    const safe = declared
      ? a.readOnlyHint === true || a.idempotentHint === true
      : FALLBACK_READONLY_TOOLS.has(t.name);
    if (safe) safeTools.add(t.name);
    else safeTools.delete(t.name);
  }
  return safeTools;
}

export function isTransientGatewayStatus(status) {
  return TRANSIENT_GATEWAY_STATUSES.has(status);
}

export function isConnectionRefused(err) {
  const code = err?.cause?.code || err?.code || "";
  return code === "ECONNREFUSED";
}

export function isTransientNetworkError(err) {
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

export function isRetryableMcpRequest(msg, safeTools, sawToolsList = false) {
  if (!msg || typeof msg !== "object") return false;
  if (SAFE_PROTOCOL_METHODS.has(msg.method)) return true;
  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    if (typeof name !== "string" || !name) return false;
    return sawToolsList ? safeTools.has(name) : FALLBACK_READONLY_TOOLS.has(name);
  }
  return false;
}

function parseRetryDelays(envVal) {
  if (!envVal) return DEFAULT_RETRY_DELAYS_MS;
  const parsed = String(envVal)
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n >= 0 && n <= 10_000)
    .slice(0, 5);
  return parsed.length > 0 ? parsed : DEFAULT_RETRY_DELAYS_MS;
}

function defaultSleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function runMcpProxy({ globals, flags }) {
  const cfg = loadConfig();
  // Without --profile the address is the one configured, so a client wired before profiles keeps its tools.
  const resolved = resolveMcpUrl({ urlFlag: globals["--url"], cfg });
  const url = flags["--profile"] ? withMcpProfile(resolved, flags["--profile"]) : resolved;
  const token =
    flags["--token"] ||
    (flags["--token-file"] ? readFileSync(flags["--token-file"], "utf8").trim() : null) ||
    resolveMcpToken({ cfg });

  if (!token) {
    throw authError(
      "valorbrain mcp: no MCP token. Pass --token vbm_…, set VALORBRAIN_MCP_TOKEN, " +
      "or run `valorbrain init --agent` (CLI >= 0.1.2 saves the MCP token as mcp_token in ~/.valorbrain/config.json)."
    );
  }
  if (!isMcpToken(token)) {
    throw authError(
      `valorbrain mcp: the MCP endpoint only accepts vbm_ tokens; got a credential starting with "${token.slice(0, 9)}". ` +
      "The REST key (vb_agent_) does not work on MCP. Use the mcp_token from `init --agent` (CLI >= 0.1.2), " +
      "set VALORBRAIN_MCP_TOKEN, or pass --token vbm_…",
      "wrong_credential_type"
    );
  }

  const retryDelays = parseRetryDelays(process.env.VALORBRAIN_MCP_RETRY_DELAYS_MS);
  const safeTools = new Set();
  let sawToolsList = false;
  let sessionId = null;
  // Messages sent before initialize has answered would go out without the
  // mcp-session-id the server hands back on it. Clients usually wait, but a
  // piped batch (initialize + initialized + tools/list) arrives at once.
  let initialized = null;
  const pending = new Set();

  process.stdin.setEncoding("utf8");
  let buffer = "";
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const p = dispatch(line);
      pending.add(p);
      p.finally(() => pending.delete(p));
    }
  });
  // Exit once every in-flight request has been answered.
  process.stdin.on("end", async () => {
    await Promise.allSettled([...pending]);
    setTimeout(() => process.exit(0), 50);
  });

  function dispatch(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return Promise.resolve(); // not JSON-RPC — nothing to do with it
    }
    if (msg && msg.method === "initialize") {
      initialized = forward(line, msg);
      return initialized;
    }
    return (initialized ?? Promise.resolve()).then(() => forward(line, msg));
  }

  async function forward(line, msg) {
    try {
      const headers = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
      };
      if (sessionId) headers["mcp-session-id"] = sessionId;

      for (let attempt = 0; ; attempt++) {
        let res;
        try {
          res = await fetch(url, { method: "POST", headers, body: line });
        } catch (e) {
          const canRetry =
            isConnectionRefused(e) ||
            (isTransientNetworkError(e) && isRetryableMcpRequest(msg, safeTools, sawToolsList));
          if (canRetry && attempt < retryDelays.length) {
            await defaultSleep(retryDelays[attempt]);
            continue;
          }
          throw e;
        }

        const sid = res.headers.get("mcp-session-id");
        if (sid) sessionId = sid;

        const ct = res.headers.get("content-type") ?? "";
        if (ct.includes("text/event-stream")) {
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let sse = "";
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            sse += decoder.decode(value, { stream: true });
            let sep;
            while ((sep = sse.indexOf("\n\n")) !== -1) {
              const frame = sse.slice(0, sep);
              sse = sse.slice(sep + 2);
              for (const l of frame.split("\n")) {
                if (l.startsWith("data:")) {
                  const data = l.slice(5).trim();
                  if (data && data !== "[DONE]") writeOut(data);
                }
              }
            }
          }
          return;
        }
        if (!res.ok) {
          const text = (await res.text()).trim();
          if (isJsonRpc(text)) {
            writeOut(text); // the server already answered in JSON-RPC
            return;
          }
          if (
            isTransientGatewayStatus(res.status) &&
            isRetryableMcpRequest(msg, safeTools, sawToolsList) &&
            attempt < retryDelays.length
          ) {
            await defaultSleep(retryDelays[attempt]);
            continue;
          }
          replyError(msg, res.status, text);
          return;
        }
        if (res.status !== 202 && res.status !== 204) {
          const text = await res.text();
          if (text.trim()) writeOut(text.trim());
        }
        return;
      }
    } catch (e) {
      // Reply as JSON-RPC error so the client knows the message was lost.
      if (msg.id !== undefined) {
        writeOut(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32603, message: `valorbrain mcp proxy: ${e.message}` },
        }));
      }
      process.stderr.write(`valorbrain mcp: ${e.message}\n`);
    }
  }

  /** Turn an HTTP failure into a JSON-RPC error for the request that caused it. */
  function replyError(msg, status, text) {
    let detail = text;
    try {
      const body = JSON.parse(text);
      detail = body.message || body.error || text;
    } catch { /* keep raw text */ }
    const auth = status === 401 || status === 403;
    const message = auth
      ? `valorbrain mcp: ${status} from the MCP host (${detail}). The MCP endpoint only accepts active vbm_ tokens.`
      : `valorbrain mcp: HTTP ${status} from the MCP host (${detail})`;
    process.stderr.write(message + "\n");
    if (msg.id !== undefined) {
      writeOut(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: auth ? -32001 : -32603, message, data: { status, body: text.slice(0, 2000) } },
      }));
    }
  }

  function writeOut(data) {
    try {
      const parsed = JSON.parse(data); // only forward valid JSON
      if (Array.isArray(parsed?.result?.tools)) {
        sawToolsList = true;
        learnSafeTools(parsed.result.tools, safeTools);
      }
      process.stdout.write(data + "\n");
    } catch { /* ignore */ }
  }
}

function isJsonRpc(text) {
  try {
    const v = JSON.parse(text);
    return !!v && typeof v === "object" && v.jsonrpc === "2.0" && ("result" in v || "error" in v);
  } catch {
    return false;
  }
}
