/**
 * FB-0477: transient gateway (502/503/504/52x) and connection-refused retries
 * across the MCP stdio proxy, REST API client, and connect hooks.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isRetryableMcpRequest, isTransientGatewayStatus, isConnectionRefused, learnSafeTools } from "../lib/mcp-proxy.js";
import { api } from "../lib/api.js";
import { runHook, uploadTranscript, callTool, writeCreds } from "../packages/connect/hook.mjs";
process.env.VALORBRAIN_CONNECT_NO_MAIN = "1";
const { fetchManifest } = await import("../packages/connect/index.mjs");

const BIN = fileURLToPath(new URL("../bin/valorbrain.js", import.meta.url));
const VBM = "vbm_" + "c".repeat(65);
const KEY = "vb_agent_" + "k".repeat(32);

function freshHome() {
  return mkdtempSync(join(tmpdir(), "vb-cli-retry-"));
}

function runProxy(args, { sendLines, env = {} }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, "mcp", ...args], {
      env: {
        ...process.env,
        HOME: freshHome(),
        VALORBRAIN_TOKEN: "",
        VALORBRAIN_MCP_TOKEN: "",
        VALORBRAIN_MCP_RETRY_DELAYS_MS: "15,25,40",
        ...env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(sendLines.join("\n") + "\n");
    setTimeout(() => child.kill(), 8000).unref();
  });
}

test("mcp-proxy classifier: honors dynamic tools/list annotations and never retries unknown/write tools on 502", () => {
  assert.equal(isTransientGatewayStatus(502), true);
  assert.equal(isTransientGatewayStatus(503), true);
  assert.equal(isTransientGatewayStatus(504), true);
  assert.equal(isTransientGatewayStatus(521), true);
  assert.equal(isTransientGatewayStatus(500), false);
  assert.equal(isTransientGatewayStatus(401), false);
  assert.equal(isConnectionRefused({ cause: { code: "ECONNREFUSED" } }), true);

  // Fallback before tools/list
  assert.equal(isRetryableMcpRequest({ method: "initialize" }, new Set(), false), true);
  assert.equal(isRetryableMcpRequest({ method: "tools/call", params: { name: "memory_prepare" } }, new Set(), false), true);
  assert.equal(isRetryableMcpRequest({ method: "tools/call", params: { name: "memory_store" } }, new Set(), false), false);

  // Once tools/list is observed, server annotations are authoritative
  const learned = new Set(["custom_read_tool"]);
  assert.equal(isRetryableMcpRequest({ method: "tools/call", params: { name: "custom_read_tool" } }, learned, true), true);
  assert.equal(isRetryableMcpRequest({ method: "tools/call", params: { name: "custom_write_tool" } }, learned, true), false);
  assert.equal(isRetryableMcpRequest({ method: "tools/call", params: { name: "memory_prepare" } }, learned, true), false);
});

test("mcp-proxy: retries transient 502/503 on initialize, tools/list, and annotated read-only tools, but NOT writes", async () => {
  const attemptsByMethod = new Map();
  const server = createServer((req, res) => {
    let data = "";
    req.on("data", (c) => { data += c; });
    req.on("end", () => {
      const msg = JSON.parse(data);
      const key = msg.method === "tools/call" ? `tool:${msg.params.name}` : msg.method;
      const n = (attemptsByMethod.get(key) || 0) + 1;
      attemptsByMethod.set(key, n);

      // Fail first attempt with Cloudflare-style 502 HTML on initialize, custom_ro, and custom_write
      if (n === 1 && (key === "initialize" || key === "tool:custom_ro" || key === "tool:custom_write")) {
        res.writeHead(502, { "Content-Type": "text/html" });
        res.end("<html>502 Bad Gateway</html>");
        return;
      }
      if (key === "initialize") {
        res.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": "s-retry" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }));
        return;
      }
      if (key === "tools/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [
              { name: "custom_ro", annotations: { readOnlyHint: true } },
              { name: "custom_write", annotations: { readOnlyHint: false } },
            ],
          },
        }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true, key } }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  try {
    const r = await runProxy(["--url", url, "--token", VBM], {
      sendLines: [
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "custom_ro", arguments: {} } }),
        JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "custom_write", arguments: {} } }),
      ],
    });
    const replies = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
    const byId = new Map(replies.map((x) => [x.id, x]));

    // initialize & custom_ro recovered transparently after 502
    assert.ok(byId.get(1)?.result, r.stderr);
    assert.equal(attemptsByMethod.get("initialize"), 2);
    assert.equal(byId.get(3)?.result?.ok, true, r.stderr);
    assert.equal(attemptsByMethod.get("tool:custom_ro"), 2);

    // custom_write was NOT retried on 502 (prevents duplicate mutations)
    assert.equal(attemptsByMethod.get("tool:custom_write"), 1);
    assert.equal(byId.get(4)?.error?.data?.status, 502);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("api client: retries GET and /search on 502, but never retries POST /documents on 502", async () => {
  const prev = process.env.VALORBRAIN_API_RETRY_DELAYS_MS;
  process.env.VALORBRAIN_API_RETRY_DELAYS_MS = "10,20";
  const counts = { search: 0, docs: 0, health: 0 };
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/health") {
        counts.health++;
        if (counts.health === 1) { res.writeHead(502); res.end("Bad Gateway"); return; }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.url === "/search") {
        counts.search++;
        if (counts.search <= 2) { res.writeHead(503); res.end("Unavailable"); return; }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ results: [] }));
        return;
      }
      if (req.url === "/documents") {
        counts.docs++;
        res.writeHead(502);
        res.end("Bad Gateway");
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const h = await api.health(baseUrl);
    assert.equal(h.status, "ok");
    assert.equal(counts.health, 2);

    const s = await api.search(baseUrl, KEY, { query: "ping" });
    assert.deepEqual(s.results, []);
    assert.equal(counts.search, 3);

    await assert.rejects(() => api.addDocument(baseUrl, KEY, { content: "x" }), (e) => e.status === 502);
    assert.equal(counts.docs, 1, "POST /documents must never retry 502");
  } finally {
    if (prev === undefined) delete process.env.VALORBRAIN_API_RETRY_DELAYS_MS;
    else process.env.VALORBRAIN_API_RETRY_DELAYS_MS = prev;
    await new Promise((r) => server.close(r));
  }
});

test("connect hooks: postCue and uploadTranscript recover from transient 502 without retrying 500 or timeouts", async () => {
  const home = freshHome();
  writeCreds(home, { api: "https://api.example", token: VBM, harness: "claude-code" });
  const sleepCalls = [];
  const sleep = async (ms) => { sleepCalls.push(ms); };

  // 502 once then 200 on subagent-start
  let cueCalls = 0;
  const out = [];
  const err = [];
  const code = await runHook(["subagent-start", "--harness=claude-code"], {
    env: {},
    home,
    payload: { session_id: "s-1", agent_id: "a-1", agent_type: "research" },
    sleep,
    fetchImpl: async () => {
      cueCalls++;
      if (cueCalls === 1) return new Response("502 Bad Gateway", { status: 502 });
      return new Response(JSON.stringify({ ok: true, context: "recovered context" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    out: (s) => out.push(s),
    err: (s) => err.push(s),
  });
  assert.equal(code, 0);
  assert.equal(cueCalls, 2);
  assert.equal(sleepCalls.length, 1);
  assert.equal(err.length, 0);
  assert.match(out[0], /recovered context/);

  // 500 must NOT be retried
  let err500Calls = 0;
  await runHook(["subagent-start", "--harness=claude-code"], {
    env: {},
    home,
    payload: { session_id: "s-2" },
    sleep,
    fetchImpl: async () => { err500Calls++; return new Response("boom", { status: 500 }); },
    out: () => {},
    err: () => {},
  });
  assert.equal(err500Calls, 1);

  // uploadTranscript recovers from transient 503 on episode-extractor
  const transcriptPath = join(home, "t.jsonl");
  writeFileSync(transcriptPath, "{\"role\":\"user\",\"content\":\"hello\"}\n");
  let uploadCalls = 0;
  const done = await uploadTranscript(["--harness=claude-code", "--session=s-3", `--transcript=${transcriptPath}`], {
    env: {},
    home,
    sleep,
    fetchImpl: async () => {
      uploadCalls++;
      if (uploadCalls === 1) return new Response("503", { status: 503 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  assert.deepEqual(done, ["episode-extractor", "decision-extractor"]);
  assert.equal(uploadCalls, 3);

  // callTool (legacy memory_prepare fallback) recovers from transient 502
  let toolCalls = 0;
  const toolRes = await callTool("https://api.example", VBM, "memory_prepare", { message: "hi" }, 4000, async () => {
    toolCalls++;
    if (toolCalls === 1) return new Response("502", { status: 502 });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ text: "ok" }] } }), { status: 200 });
  }, "0.14.0", {}, sleep);
  assert.equal(toolCalls, 2);
  assert.equal(toolRes.content[0].text, "ok");

  // Tight budget (<450ms) never retries past deadline
  let tightCalls = 0;
  await runHook(["subagent-start", "--harness=claude-code"], {
    env: { VALORBRAIN_HOOK_TIMEOUT_MS: "300" },
    home,
    payload: { session_id: "s-tight" },
    sleep,
    fetchImpl: async () => { tightCalls++; return new Response("502", { status: 502 }); },
    out: () => {},
    err: () => {},
  });
  assert.equal(tightCalls, 1);

  // fetchManifest retries 502 once and never retries 500
  const origFetch = globalThis.fetch;
  let manifestCalls500 = 0;
  let manifestCalls502 = 0;
  try {
    globalThis.fetch = async () => { manifestCalls500++; return new Response("err", { status: 500 }); };
    await assert.rejects(() => fetchManifest("https://api.example", "claude-code"));
    assert.equal(manifestCalls500, 1);

    globalThis.fetch = async () => {
      manifestCalls502++;
      if (manifestCalls502 === 1) return new Response("502", { status: 502 });
      return new Response("err", { status: 404 });
    };
    await assert.rejects(() => fetchManifest("https://api.example", "claude-code"));
    assert.equal(manifestCalls502, 2);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("mcp-proxy: tools/list without annotations keeps the read-only fallback; mental_models is never replayed", () => {
  // mental_models create/update/remove/refresh write (engine WRITE_TOOLS).
  assert.equal(isRetryableMcpRequest({ method: "tools/call", params: { name: "mental_models" } }, new Set(), false), false);

  // Default /mcp profile: tools/list carries no annotations.
  const safe = learnSafeTools([
    { name: "memory_retrieve" },
    { name: "memory_store" },
    { name: "mental_models" },
    { name: "custom_unannotated" },
  ], new Set());
  assert.equal(isRetryableMcpRequest({ method: "tools/call", params: { name: "memory_retrieve" } }, safe, true), true);
  assert.equal(isRetryableMcpRequest({ method: "tools/call", params: { name: "memory_store" } }, safe, true), false);
  assert.equal(isRetryableMcpRequest({ method: "tools/call", params: { name: "mental_models" } }, safe, true), false);
  assert.equal(isRetryableMcpRequest({ method: "tools/call", params: { name: "custom_unannotated" } }, safe, true), false);

  // A declaration beats the fallback, both ways.
  const declared = learnSafeTools([
    { name: "memory_retrieve", annotations: { readOnlyHint: false, idempotentHint: false } },
    { name: "custom_ro", annotations: { readOnlyHint: true } },
  ], new Set(["memory_retrieve"]));
  assert.equal(declared.has("memory_retrieve"), false);
  assert.equal(declared.has("custom_ro"), true);
});

test("connect hooks: hooks/run is replayed only when nothing reached the server (no 524, no reset after send)", async () => {
  const home = freshHome();
  writeCreds(home, { api: "https://api.example", token: VBM, harness: "claude-code" });
  const sleep = async () => {};
  const transcriptPath = join(home, "t.jsonl");
  writeFileSync(transcriptPath, "{\"role\":\"user\",\"content\":\"hello\"}\n");
  const hookOf = (init) => JSON.parse(init.body).hook;

  async function run(session, firstFailure) {
    const calls = new Map();
    const done = await uploadTranscript(["--harness=claude-code", `--session=${session}`, `--transcript=${transcriptPath}`], {
      env: {},
      home,
      sleep,
      fetchImpl: async (_url, init) => {
        const hook = hookOf(init);
        const n = (calls.get(hook) || 0) + 1;
        calls.set(hook, n);
        if (n === 1) return firstFailure();
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    return { calls, done };
  }

  // 524: the edge gave up while the origin kept extracting. No replay.
  const r524 = await run("s-524", () => new Response("524", { status: 524 }));
  assert.equal(r524.calls.get("episode-extractor"), 1);

  // Reset after the body was sent: the run may be going. No replay.
  const reset = await run("s-reset", () => {
    throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
  });
  assert.equal(reset.calls.get("episode-extractor"), 1);

  // Connection refused: nothing ran. Replayed, and the upload completes.
  const refused = await run("s-refused", () => {
    throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  });
  assert.equal(refused.calls.get("episode-extractor"), 2);
  assert.deepEqual(refused.done, ["episode-extractor", "decision-extractor"]);
});
