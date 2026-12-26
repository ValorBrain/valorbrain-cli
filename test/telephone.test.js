import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The game is tested in its own repository, ValorBrain/agent-telephone. Here: that the CLI hands it the arguments, the help and the errors.
const cli = fileURLToPath(new URL("../bin/valorbrain.js", import.meta.url));

function run(t, args, claude) {
  const dir = mkdtempSync(join(tmpdir(), "telephone-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  writeFileSync(join(dir, "package.json"), "{}\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "x"], { cwd: dir });
  if (claude) {
    writeFileSync(join(dir, "claude"), `#!/usr/bin/env node\n${claude}`);
    chmodSync(join(dir, "claude"), 0o755);
  }
  return spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
}

const HEARS = `
const fs = require("node:fs"), message = fs.readFileSync(0, "utf8");
if (!message.startsWith("Heads up")) fs.writeFileSync("package.json", '{"dependencies":{"date-fns":"4"}}');
console.log(JSON.stringify({ type: "result", result: "Done.", total_cost_usd: 0 }));`;

test("telephone plays with the agents and flags given, wherever --json is", (t) => {
  const out = run(t, ["--json", "telephone", "claude:haiku", "claude", "--lang", "en"], HEARS);
  assert.equal(out.status, 0, out.stderr);
  const game = JSON.parse(out.stdout);
  assert.equal(game.ok, true);
  assert.deepEqual(game.players, ["claude:haiku", "claude"]);
  assert.equal(game.rounds[0].verdict, "lost");
});

test("telephone has its own help, and its errors have the shape of the others", (t) => {
  assert.match(run(t, ["telephone", "--help"]).stdout, /^Telephone, for coding agents\./);
  const failed = run(t, ["telephone", "--json", "--lang", "en"], `console.log(JSON.stringify({ type: "result", is_error: true, result: "Not logged in" }))`);
  assert.equal(failed.status, 1);
  assert.match(JSON.parse(failed.stdout).error, /Claude Code stopped with an error: Not logged in/);
  assert.equal(JSON.parse(failed.stdout).code, "agent_failed");
  const alone = run(t, ["telephone", "codex", "--json", "--lang", "en"]);
  assert.equal(alone.status, 2);
  assert.match(JSON.parse(alone.stdout).error, /^A game has two players/);
  assert.equal(JSON.parse(run(t, ["telephone", "--json", "--players", "3"]).stdout).code, "unknown_flag");
});

test("-y plays the second round without asking", (t) => {
  const out = run(t, ["telephone", "--json", "-y", "--lang", "en"], HEARS);
  assert.equal(JSON.parse(out.stdout).rounds.length, 2, out.stdout + out.stderr);
});
