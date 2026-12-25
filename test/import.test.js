/**
 * `import`: a folder of markdown becomes memory, one document per file and one per entry of a decision log. Running it again
 * revises what changed, and only `--prune` forgets, and only what an import stored.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { documentsOf, splitLog } from "../lib/cmd-import.js";

const BIN = fileURLToPath(new URL("../bin/valorbrain.js", import.meta.url));
const KEY = "vb_agent_" + "k".repeat(32);

/** Fake engine: documents by (collection, path), listed by glob and forgotten by row id, as the real one. */
async function fakeEngine({ limited = 0 } = {}) {
  const docs = new Map();
  let busy = limited;
  let nextId = 1;
  const server = createServer((req, res) => {
    let data = "";
    req.on("data", (c) => { data += c; });
    req.on("end", () => {
      const send = (status, body, headers = {}) => { res.writeHead(status, { "Content-Type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
      if (busy > 0) { busy--; return send(429, { error: "rate limit" }, { "Retry-After": "0" }); }
      const url = new URL(req.url, "http://engine");
      if (req.method === "POST" && url.pathname === "/documents") {
        const doc = JSON.parse(data);
        const id = `${doc.collection}/${doc.path}`;
        const before = docs.get(id);
        const action = !before ? "created" : before.content === doc.content ? "unchanged" : "updated";
        docs.set(id, { ...doc, id: before?.id ?? nextId++ });
        return send(200, { docid: "a1b2c3", path: doc.path, action });
      }
      if (req.method === "GET" && url.pathname === "/documents") {
        const prefix = `${url.searchParams.get("collection")}/${url.searchParams.get("pattern").replace("**", "")}`;
        return send(200, { documents: [...docs].filter(([path]) => path.startsWith(prefix)).map(([path, d]) => ({ id: d.id, docid: "a1b2c3", path })) });
      }
      const forget = /^\/documents\/(?:id%3A|id:)(\d+)\/forget$/.exec(url.pathname);
      if (req.method === "POST" && forget) {
        for (const [path, d] of docs) if (d.id === Number(forget[1])) docs.delete(path);
        return send(200, { forgotten: true });
      }
      send(404, { error: "not found" });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { docs, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

function folder(files) {
  const root = join(mkdtempSync(join(tmpdir(), "vb-import-")), "Company Brain");
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
}

function run(args, { url = "", key = KEY } = {}) {
  return new Promise((resolve) => {
    const home = mkdtempSync(join(tmpdir(), "vb-home-"));
    const child = spawn(process.execPath, [BIN, ...args, "--json"], {
      env: { ...process.env, HOME: home, USERPROFILE: home, VALORBRAIN_API_KEY: key, VALORBRAIN_API_URL: url, VALORBRAIN_TOKEN: "", VALORBRAIN_API_TOKEN: "", VALORBRAIN_URL: "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (c) => { out += c; });
    child.on("close", (code) => resolve({ code, out: JSON.parse(out) }));
  });
}

const BRAIN = {
  "context.md": "# Who we are\n\nWe clean offices.\n",
  "decisions/log.md": "# Decisions\n\n## 2026-12-24: Shipping is free from 299\n\nAna, in the Monday call.\n\n## 2026-11-30: Shipping is free from 199\n\nStatus: superseded on 2026-12-24.\n",
};

test("a dry run lists the memories without a credential and without sending anything", async () => {
  const { code, out } = await run(["import", folder(BRAIN), "--dry-run"], { url: "http://127.0.0.1:1", key: "" });
  assert.equal(code, 0);
  assert.equal(out.collection, "company-brain");
  assert.deepEqual(out.documents.map((d) => [d.path, d.content_type, d.event_at]), [
    ["import/context.md", "note", undefined],
    ["import/decisions/log.md/2026-12-24-shipping-is-free-from-299", "decision", "2026-12-24"],
    ["import/decisions/log.md/2026-11-30-shipping-is-free-from-199", "note", "2026-11-30"],
  ]);
});

test("a second import revises what changed, and only --prune forgets what left the folder", async () => {
  const engine = await fakeEngine();
  const brain = folder(BRAIN);
  assert.equal((await run(["import", brain], engine)).out.created, 3);
  engine.docs.set("company-brain/written-by-an-agent", { id: 99, content: "not from an import" });

  writeFileSync(join(brain, "context.md"), "# Who we are\n\nWe clean offices and shops.\n");
  rmSync(join(brain, "decisions"), { recursive: true });
  const second = (await run(["import", brain], engine)).out;
  assert.deepEqual([second.created, second.updated, second.unchanged], [0, 1, 0]);
  assert.equal(second.not_in_folder.length, 2);
  assert.equal(engine.docs.size, 4, "without --prune nothing is forgotten");

  const third = (await run(["import", brain, "--prune"], engine)).out;
  assert.equal(third.forgotten.length, 2);
  assert.deepEqual([...engine.docs.keys()].sort(), ["company-brain/import/context.md", "company-brain/written-by-an-agent"]);
  await engine.close();
});

test("what git ignores, dot folders, node_modules and --exclude stay out", async () => {
  const brain = folder({ ...BRAIN, ".gitignore": "private/\n", "private/salaries.md": "# Salaries, not for agents", ".claude/skill.md": "# A skill of the tool", "node_modules/x/readme.md": "# A dependency", "raw/call.md": "# A raw transcript" });
  execFileSync("git", ["init", "-q", brain]);
  const { out } = await run(["import", brain, "--exclude", "raw/", "--exclude", "decisions", "--dry-run"]);
  assert.deepEqual(out.documents.map((d) => d.path), ["import/context.md"]);
});

test("over the rate limit it waits and sends again", async () => {
  const engine = await fakeEngine({ limited: 3 });
  const { code, out } = await run(["import", folder(BRAIN)], engine);
  assert.equal(code, 0);
  assert.deepEqual([out.created, out.failed.length], [3, 0]);
  await engine.close();
});

test("a rejected key stops the import once, with the exit code of a credential", async () => {
  const server = createServer((req, res) => { res.writeHead(401); res.end('{"error":"invalid_token"}'); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { code, out } = await run(["import", folder(BRAIN)], { url: `http://127.0.0.1:${server.address().port}` });
  assert.equal(code, 3);
  assert.equal(out.ok, false);
  await new Promise((r) => server.close(r));
});

test("dated bullets: each one is an entry with its nested lines, and a struck one is not a decision", () => {
  const docs = documentsOf("DECISIONS.md", "# Decisions\n\n- 2026-12-25: Refunds above 500 wait for finance. (Ana)\n  The last two were wrong.\n- ~~2026-11-30: Free from 199.~~ Replaced on 2026-12-24.\n", "c");
  assert.deepEqual(docs.map((d) => [d.title, d.content_type, d.event_at]), [
    ["2026-12-25: Refunds above 500 wait for finance. (Ana)", "decision", "2026-12-25"],
    ["[replaced] 2026-11-30: Free from 199. Replaced on 2026-12-24.", "note", "2026-11-30"],
  ]);
  assert.match(docs[0].content, /The last two were wrong/);
});

test("a table: each row is an entry, with the names of its columns", () => {
  const { entries } = splitLog("| ID | Date | Decision | Why |\n|---|---|---|---|\n| D1 | 2026-10-27 | Prices only in the CRM | two versions |\n| D2 | 2026-10-28 | No discounts by chat | margin |\n");
  assert.deepEqual(entries.map((e) => e.title), ["Prices only in the CRM", "No discounts by chat"]);
  assert.equal(entries[0].text, "ID: D1\nDate: 2026-10-27\nDecision: Prices only in the CRM\nWhy: two versions");
});

test("a heading inside a code block is not an entry, and a short log without dates stays whole", () => {
  assert.equal(splitLog("## 1. Real\n\n```sh\n## 2. not a heading\n```\n"), null);
  assert.equal(splitLog("## Product\n\nOne screen.\n\n## Design\n\nOne color.\n"), null);
});

test("a superseded record is imported as a note that says so, and the rest of the ADR folder as decisions", () => {
  const [old] = documentsOf("docs/adr/0002-use-mongo.md", "# 2. Use Mongo\n\nStatus: Superseded by 0003\n", "c");
  const [current] = documentsOf("docs/adr/0003-use-postgres.md", "---\nstatus: Accepted\ndate: 2026-10-01\n---\n# 3. Use Postgres\n", "c");
  const [index] = documentsOf("docs/adr/README.md", "# Records\n\n2026-10-01\n", "c");
  assert.deepEqual([old.title, old.content_type], ["[replaced] 2. Use Mongo", "note"]);
  assert.deepEqual([current.title, current.content_type, current.event_at], ["3. Use Postgres", "decision", "2026-10-01"]);
  assert.deepEqual([index.content_type, index.event_at], ["note", undefined]);
});
