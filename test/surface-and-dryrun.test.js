import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { formatJson } from "../lib/output.js";

const execFileAsync = promisify(execFile);
const BIN = fileURLToPath(new URL("../bin/valorbrain.js", import.meta.url));

async function runCli(args, env = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [BIN, ...args], {
      encoding: "utf8",
      env: { ...process.env, HOME: "/tmp/vb-cli-test-nonexistent-home", ...env },
    });
    return { status: 0, stdout, stderr };
  } catch (err) {
    return { status: typeof err.code === "number" ? err.code : 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

test("output formatJson: condensed single-line when non-TTY, pretty when pretty=true", () => {
  const sample = { ok: true, a: 1, nested: { b: 2 } };
  const compact = formatJson(sample, { pretty: false });
  assert.equal(compact.includes("\n"), false);
  const pretty = formatJson(sample, { pretty: true });
  assert.equal(pretty.includes("\n  "), true);
});

test("add --dry-run validates locally without auth or network and emits single-line JSON", async () => {
  const r = await runCli(["add", "deploy checklist", "--key", "deploy-check", "--type", "milestone", "--dry-run", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim().includes("\n"), false, "non-TTY JSON should be condensed single-line");
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.dry_run, true);
  assert.equal(out.method, "POST");
  assert.equal(out.path, "/documents");
  assert.equal(out.payload.path, "cli/key/deploy-check");
  assert.equal(out.payload.content_type, "milestone");
});

test("forget --dry-run validates docid locally without auth or network", async () => {
  const ok = await runCli(["forget", "#a1b2c3", "--dry-run", "--json"]);
  assert.equal(ok.status, 0, ok.stderr);
  const parsed = JSON.parse(ok.stdout);
  assert.equal(parsed.dry_run, true);
  assert.equal(parsed.docid, "a1b2c3");

  const bad = await runCli(["forget", "not-a-docid", "--dry-run", "--json"]);
  assert.equal(bad.status, 2);
});

test("schema & discover consume /.well-known/valorbrain-surface.json cleanly", async () => {
  const manifest = {
    schema_version: 1,
    sha: "test12345678",
    mcp_tools: [
      {
        name: "upsert_keyed_fact",
        toolset: "agent",
        status: "canonical",
        description: "Store or approve a dated keyed fact with authority rules.",
        shape: "{ fact_key?: string, fact_value?: string, release_lock?: boolean }",
        fields: [{ name: "fact_key", required: false, type: "string" }],
      },
    ],
    tenant_features: [
      {
        key: "require_verified_human_order",
        category: "governance",
        default_enabled: false,
        label: { pt: "Exigir ordem verificada", en: "Require verified human orders" },
        summary: { pt: "Recusa declared", en: "Rejects agent-declared human orders" },
      },
    ],
    errors: [
      {
        code: "unknown_tool_argument",
        status: [200],
        surfaces: ["mcp_tool"],
        cause: { pt: "Arg desconhecido", en: "Unknown MCP argument supplied" },
        action: { pt: "Use Shape", en: "Use the returned Shape hint" },
      },
    ],
    public_rest_paths: ["/.well-known/valorbrain-surface.json", "/search"],
  };

  const srv = http.createServer((req, res) => {
    if (req.url === "/.well-known/valorbrain-surface.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(manifest));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = srv.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const sTool = await runCli(["schema", "upsert_keyed_fact", "--url", baseUrl, "--json"]);
    assert.equal(sTool.status, 0, sTool.stderr);
    const tOut = JSON.parse(sTool.stdout);
    assert.equal(tOut.kind, "tool");
    assert.equal(tOut.name, "upsert_keyed_fact");
    assert.ok(tOut.shape.includes("release_lock"));

    const sFeat = await runCli(["schema", "require_verified_human_order", "--url", baseUrl, "--json"]);
    assert.equal(sFeat.status, 0, sFeat.stderr);
    assert.equal(JSON.parse(sFeat.stdout).kind, "feature");

    const sCli = await runCli(["schema", "add", "--kind", "cli", "--json"]);
    assert.equal(sCli.status, 0, sCli.stderr);
    assert.equal(JSON.parse(sCli.stdout).kind, "cli");

    const disc = await runCli(["discover", "verified", "--url", baseUrl, "--json"]);
    assert.equal(disc.status, 0, disc.stderr);
    const dOut = JSON.parse(disc.stdout);
    assert.equal(dOut.ok, true);
    assert.equal(dOut.manifest_sha, "test12345678");
    assert.ok(dOut.results.some((x) => x.name === "require_verified_human_order"));
  } finally {
    srv.close();
  }
});
