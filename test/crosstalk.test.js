import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "../lib/cmd-crosstalk.js";

const cli = fileURLToPath(new URL("../bin/valorbrain.js", import.meta.url));
const OFF = { disableClaudeAiConnectors: true, permissions: { blockReadsOutsideWorkingDirectories: true } };
const LOCAL = ".claude/settings.local.json";

/** A home folder with Claude Code's files, and what the command says about it. */
function computer(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "crosstalk-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const at = (path) => join(home, path);
  const git = (path, ...args) => execFileSync("git", ["-C", at(path), "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
  const write = (path, text) => (mkdirSync(dirname(at(path)), { recursive: true }), writeFileSync(at(path), typeof text === "string" ? text : JSON.stringify(text)));
  const slug = (path) => at(path).replace(/[^a-zA-Z0-9]/g, "-");
  const run = (args, more = {}) => {
    const env = { ...process.env, HOME: home, ...more };
    for (const name of ["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_PROJECT_DIR_NAME", "CLAUDE_CODE_DISABLE_AUTO_MEMORY"]) if (!(name in more)) delete env[name];
    const out = spawnSync(process.execPath, [cli, "crosstalk", ...args], { encoding: "utf8", env });
    return args.includes("--json") ? JSON.parse(out.stdout) : out.stdout + out.stderr;
  };
  return {
    at, git, write, run,
    read: (path) => JSON.parse(readFileSync(at(path), "utf8")),
    text: (path) => readFileSync(at(path), "utf8"),
    repo: (...paths) => {
      for (const path of paths) {
        mkdirSync(at(path), { recursive: true });
        git(path, "init", "-q");
        git(path, "commit", "-qm", "x", "--allow-empty");
      }
    },
    commit: (path) => (git(path, "add", "-Af"), git(path, "commit", "-qm", "more")),
    /** Claude Code was used there: a conversation is saved under the name of the folder. */
    used: (...paths) => {
      for (const path of paths) write(`.claude/projects/${slug(path)}/${Math.random()}.jsonl`, `{"type":"summary"}\n${JSON.stringify({ parentUuid: null, cwd: at(path), message: "x" })}\n`);
    },
    note: (path, name) => write(`.claude/projects/${slug(path)}/memory/${name}.md`, name),
  };
}

test("two folders whose names collide share a memory; worktrees and subfolders of one repository don't", (t) => {
  const c = computer(t);
  c.repo("clients/nova/store", "clients/nova-store", "clients/solo");
  c.git("clients/solo", "worktree", "add", "-q", c.at("clients/solo-wt"), "-b", "wt");
  mkdirSync(c.at("clients/solo/src"));
  c.used("clients/nova/store", "clients/solo", "clients/solo/src", "clients/solo-wt");
  c.note("clients/nova/store", "MEMORY");
  c.note("clients/nova/store", "prices");
  const found = c.run([c.at("clients"), "--json"]);
  assert.deepEqual(found.projects, ["clients/nova-store", "clients/nova/store", "clients/solo"].map(c.at));
  assert.equal(found.memories.length, 1);
  assert.deepEqual(found.memories[0].projects, [c.at("clients/nova-store"), c.at("clients/nova/store")]);
  assert.equal(found.memories[0].notes, 1);
});

test("a project that no longer exists still counts for the one that inherited its notes", (t) => {
  const c = computer(t);
  c.repo("work/my-app");
  c.used("work/my_app", "work/my-app");
  assert.deepEqual(c.run(["--json"]).memories[0].gone, [c.at("work/my_app")]);
  assert.match(c.run([]), /my_app \(no longer there\)/);
});

test("names that differ only in capital letters share a memory where the disk ignores them", (t) => {
  const c = computer(t);
  c.repo("w/Acme/api", "w/acme-api"), c.used("w/Acme/api", "w/acme-api");
  assert.equal(c.run([c.at("w"), "--json"]).memories.length, existsSync(c.at("W")) ? 1 : 0);
});

test("a name chosen for every project is one memory for all, and memory turned off is none", (t) => {
  const c = computer(t);
  c.repo("w/a", "w/b");
  const config = { CLAUDE_CONFIG_DIR: c.at("other") };
  assert.equal(c.run([c.at("w"), "--json"], config).memories.length, 0);
  assert.equal(c.run([c.at("w"), "--json"], { ...config, CLAUDE_CODE_PROJECT_DIR_NAME: "work" }).memories[0].projects.length, 2);
  assert.equal(c.run([c.at("w"), "--json"], { ...config, CLAUDE_CODE_PROJECT_DIR_NAME: "work", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" }).memories.length, 0);
});

test("connectors and outside files count as off only where they are off in a subfolder too", (t) => {
  const c = computer(t);
  c.repo("clients/open", "clients/main-folder-only", "clients/closed");
  c.write(".claude.json", { claudeAiMcpEverConnected: ["claude.ai Slack", "claude.ai Gmail"], mcpServers: { crm: {} } });
  c.write("clients/main-folder-only/.claude/settings.json", OFF);
  c.write(`clients/closed/${LOCAL}`, OFF);
  const found = c.run([c.at("clients"), "--json"]);
  const [halfway, open] = [c.at("clients/main-folder-only"), c.at("clients/open")];
  assert.deepEqual(found.connectors, { names: ["Slack", "Gmail"], projects: [halfway, open], off_only_in_main_folder: [halfway] });
  assert.deepEqual(found.files, { projects: [halfway, open], off_only_in_main_folder: [halfway] });
  assert.deepEqual(found.servers, ["crm"]);
  assert.match(c.run([c.at("clients")]), /1 project set it in \.claude\/settings\.json, which doesn't count when Claude Code is opened in a subfolder/);
  assert.equal(existsSync(c.at("clients/open/.claude")), false, "reading writes nothing");
});

test("instructions: a CLAUDE.md above the projects, and an AGENTS.md where no CLAUDE.md takes its place", (t) => {
  const c = computer(t);
  c.repo("a/one", "a/two", "b/one", "b/two", "b/three");
  c.write("a/CLAUDE.md", "rules"), c.write("a/AGENTS.md", "not read, because of CLAUDE.md");
  c.write("b/AGENTS.md", "rules"), c.write("b/three/CLAUDE.md", "its own");
  assert.deepEqual(c.run([c.at("a"), "--json"]).instructions, [{ file: c.at("a/CLAUDE.md"), projects: 2 }]);
  assert.deepEqual(c.run([c.at("b"), "--json"]).instructions, [{ file: c.at("b/AGENTS.md"), projects: 2 }]);
  c.write(".claude/CLAUDE.md", "mine"), c.write(".claude/rules/style.md", "mine");
  assert.deepEqual(c.run([c.at("b"), "--json"]).instructions.slice(1), [{ file: c.at(".claude/CLAUDE.md"), projects: 3 }, { file: c.at(".claude/rules"), projects: 3 }]);
});

test("--fix gives each project a memory and closes the rest, keeps what was in the files, and has nothing to do the second time", (t) => {
  const c = computer(t);
  const names = ["clients/nova-store", "clients/nova/store", "clients/solo"];
  c.repo(...names), c.used(...names);
  c.note("clients/nova-store", "prices");
  c.write(`clients/solo/${LOCAL}`, '{\r\n\t"env": { "A": "1" },\r\n\t"permissions": { "allow": ["Bash(ls)"] }\r\n}\r\n');
  c.git("clients/solo", "config", "core.excludesFile", "/dev/null");
  const planned = c.run([c.at("clients"), "--fix", "--dry-run", "--json"]);
  assert.deepEqual(planned.changed.map((f) => f.project).sort(), names.map(c.at));
  assert.equal(existsSync(c.at("clients/nova-store/.claude")), false);

  const done = c.run([c.at("clients"), "--fix", "--json"]);
  assert.deepEqual(done.changed, planned.changed);
  assert.deepEqual(c.read(`clients/solo/${LOCAL}`), { env: { A: "1" }, permissions: { allow: ["Bash(ls)"], blockReadsOutsideWorkingDirectories: true }, disableClaudeAiConnectors: true });
  assert.match(c.text(`clients/solo/${LOCAL}`), /^\{\r\n\t"env"/, "indentation and line endings stay");
  assert.deepEqual(c.read(`clients/nova/store/${LOCAL}`), { ...OFF, autoMemoryDirectory: "~/.claude/memory/nova__store" });
  assert.deepEqual(c.read(`clients/nova-store/${LOCAL}`), { ...OFF, autoMemoryDirectory: "~/.claude/memory/nova-store" });
  for (const p of names) assert.equal(c.git(p, "status", "--porcelain", "-uall"), "", "Git sees nothing new");
  assert.match(done.messages[0], /Copy the ones about ~\/clients\/nova\/store to ~\/\.claude\/memory\/nova__store\./);

  const after = c.run([c.at("clients"), "--json"]);
  assert.deepEqual([after.memories, after.connectors.projects, after.files.projects], [[], [], []]);
  assert.match(c.run([c.at("clients"), "--fix"]), /Nothing to change/);
});

test("--fix never leaves a project without memory: Claude Code ignores a folder chosen by the repository once the outside files are closed", (t) => {
  const c = computer(t);
  c.repo("w/committed", "w/tracked", "w/other");
  c.write("w/committed/.claude/settings.json", { autoMemoryDirectory: "~/notes" }), c.commit("w/committed");
  c.write(`w/tracked/${LOCAL}`, { ...OFF, autoMemoryDirectory: "~/more-notes" }), c.commit("w/tracked");
  c.write("w/loose/readme.md", "not a repository"), c.write("w/loo-se/readme.md", ""), c.write("w/loo/se/readme.md", "");
  c.used("w/loo-se", "w/loo/se");
  assert.deepEqual(c.run([c.at("w"), "--json"]).without_memory, [c.at("w/tracked")]);

  const { skipped } = c.run([c.at("w"), "--fix", "--json"]);
  assert.deepEqual(c.read(`w/committed/${LOCAL}`), { ...OFF, autoMemoryDirectory: "~/notes" });
  assert.deepEqual(c.read(`w/loo-se/${LOCAL}`), { disableClaudeAiConnectors: true, autoMemoryDirectory: "~/.claude/memory/loo-se" });
  assert.deepEqual(skipped.map((s) => [s.file, s.reason.split(",")[0]]), [
    [c.at(`w/loo-se/${LOCAL}`), "the outside files stay open"],
    [c.at(`w/loo/se/${LOCAL}`), "the outside files stay open"],
  ]);
  assert.deepEqual(c.run([c.at("w"), "--json"]).without_memory, [c.at("w/tracked")]);
});

test("--fix leaves two folders without Git on their shared memory when their outside files were already closed", (t) => {
  const c = computer(t);
  c.write("w/a-b/x.md", ""), c.write("w/a/b/x.md", ""), c.used("w/a-b", "w/a/b"), c.note("w/a-b", "prices");
  c.write(".claude/settings.json", OFF);
  const { changed, skipped, messages } = c.run([c.at("w"), "--fix", "--json"]);
  assert.deepEqual([changed, messages], [[], []]);
  assert.deepEqual(skipped.map((s) => s.reason.split(",")[0]), ["it keeps the shared memory", "it keeps the shared memory"]);
  assert.deepEqual(c.run([c.at("w"), "--json"]).without_memory, []);
});

test("--fix moves only the folder that can have a memory of its own, when a committed file closes the other one", (t) => {
  const c = computer(t);
  c.write("w/a-b/.claude/settings.json", OFF), c.write("w/a/b/x.md", ""), c.used("w/a-b", "w/a/b"), c.note("w/a-b", "prices");
  const { skipped, messages } = c.run([c.at("w"), "--fix", "--json"]);
  assert.deepEqual(skipped.map((s) => [s.file, s.reason.split(",")[0]]), [[c.at(`w/a-b/${LOCAL}`), "it keeps the shared memory"], [c.at(`w/a/b/${LOCAL}`), "the outside files stay open"]]);
  assert.deepEqual(c.read(`w/a-b/${LOCAL}`), { disableClaudeAiConnectors: true });
  assert.match(messages[0], /~\/w\/a-b still uses the old folder/);
  assert.deepEqual(c.run([c.at("w"), "--json"]).without_memory, []);
});

test("a memory folder chosen through a linked .claude doesn't count with the outside files closed", (t) => {
  const c = computer(t);
  c.repo("w/a"), c.write("settings-of-mine/settings.local.json", { ...OFF, autoMemoryDirectory: "~/notes" });
  symlinkSync(c.at("settings-of-mine"), c.at("w/a/.claude"));
  assert.deepEqual(c.run([c.at("w"), "--json"]).without_memory, [c.at("w/a")]);
});

test("--fix leaves a file alone when it can't change it safely, and says why", (t) => {
  const c = computer(t);
  c.repo("w/comments", "w/tracked", "w/linked", "w/fine", "w/odd");
  c.write("w/odd/.claude", "a file, for some reason");
  c.write(`w/comments/${LOCAL}`, "{ // mine\n}");
  c.write(`w/tracked/${LOCAL}`, { model: "opus" }), c.commit("w/tracked");
  c.write("dotfiles/claude.json", { model: "opus" });
  mkdirSync(c.at("w/linked/.claude")), symlinkSync(c.at("dotfiles/claude.json"), c.at(`w/linked/${LOCAL}`));
  const { changed, skipped } = c.run([c.at("w"), "--fix", "--json"]);
  assert.deepEqual(changed.map((f) => f.project), [c.at("w/fine")]);
  assert.deepEqual(skipped.map((s) => s.reason.split(",")[0]), ["it isn't valid JSON", "it's a link to another place", ".claude is a file", "Git tracks it"]);
  assert.equal(c.text(`w/comments/${LOCAL}`), "{ // mine\n}");
  assert.deepEqual(c.read("dotfiles/claude.json"), { model: "opus" });
  assert.equal(c.git("w/tracked", "status", "--porcelain"), "");
});

test("--fix never picks a memory folder that is in use, and doesn't touch a project outside the folder", (t) => {
  const c = computer(t);
  c.repo("w/x.y", "w/x-y", "w/z", "w-x-y"), c.used("w/x.y", "w/x-y", "w-x-y");
  c.write(".claude/memory/w__x-y/old.md", "somebody's");
  c.write(`w/z/${LOCAL}`, { autoMemoryDirectory: "~/.claude/memory/w__x.y" });
  const done = c.run([c.at("w"), "--fix", "--json"]);
  assert.deepEqual([c.read(`w/x-y/${LOCAL}`), c.read(`w/x.y/${LOCAL}`)].map((s) => s.autoMemoryDirectory), ["~/.claude/memory/w__x-y-2", "~/.claude/memory/w__x.y-2"]);
  assert.deepEqual(done.outside, [c.at("w-x-y")]);
  assert.equal(existsSync(c.at("w-x-y/.claude")), false);
});

test("--fix asks for a folder, because it turns connectors off; the memories alone don't need one", (t) => {
  const c = computer(t);
  c.repo("a/b", "a-b"), c.used("a/b", "a-b");
  assert.equal(c.run(["--fix", "--json"]).code, "missing_folder");
  assert.equal(c.run(["--only", "files", "--json"]).code, "missing_flag");
  assert.equal(c.run([c.at("nowhere"), "--json"]).code, "not_a_folder");
  const { changed } = c.run(["--fix", "--only", "memory", "--json"]);
  assert.deepEqual(changed.map((f) => f.keys), [{ autoMemoryDirectory: "~/.claude/memory/a-b" }, { autoMemoryDirectory: "~/.claude/memory/a__b" }]);
});

test("Claude Code opened in the folder that holds the projects is reported, and isn't one of them", (t) => {
  const c = computer(t);
  c.repo("clients/a", "clients/b"), c.used("clients", "clients/a");
  const found = c.run([c.at("clients"), "--json"]);
  assert.deepEqual(found.above, [c.at("clients")]);
  assert.deepEqual(found.projects, [c.at("clients/a"), c.at("clients/b")]);
  c.run([c.at("clients"), "--fix"]);
  assert.equal(existsSync(c.at("clients/.claude")), false);
});

test("projects behind a link are found once, and a folder that can't be read doesn't stop it", (t) => {
  const c = computer(t);
  c.repo("elsewhere/app", "w/api");
  symlinkSync(c.at("elsewhere/app"), c.at("w/app")), symlinkSync(c.at("w"), c.at("w/loop"));
  mkdirSync(c.at("w/locked")), chmodSync(c.at("w/locked"), 0);
  c.write("w/odd/.git", "nothing that Git knows"), chmodSync(c.at("w/odd/.git"), 0);
  const { projects } = c.run([c.at("w"), "--json"]);
  assert.deepEqual(projects, [c.at("elsewhere/app"), c.at("w/api"), c.at("w/odd")]);
  assert.deepEqual(c.run([c.at("w"), "--fix", "--json"]).outside, [c.at("elsewhere/app")]);
  assert.equal(existsSync(c.at("elsewhere/app/.claude")), false, "it only writes inside the folder");
  chmodSync(c.at("w/locked"), 0o755);
});

test("on Windows, a subfolder where Claude Code was opened doesn't get the project's local settings", (t) => {
  const c = computer(t);
  c.repo("w/a"), c.write("w/a/src/x.js", ""), c.used("w/a", "w/a/src");
  const before = process.env.HOME;
  t.after(() => void (process.env.HOME = before));
  process.env.HOME = c.at(".");
  assert.deepEqual(inspect(c.at("w"), "win32").projects[0].uncovered, [c.at("w/a/src")]);
  assert.deepEqual(inspect(c.at("w"), "linux").projects[0].uncovered, []);
});

test("the notes are sorted out of the old folder when a project outside still uses it, and a plugin on for everybody is listed", (t) => {
  const c = computer(t);
  c.repo("w/x-y", "w-x-y"), c.used("w/x-y", "w-x-y"), c.note("w-x-y", "prices");
  c.write(".claude/settings.json", { enabledPlugins: { "crm@acme": true, "old@acme": false } });
  assert.deepEqual(c.run([c.at("w"), "--json"]).plugins, ["crm"]);
  assert.match(c.run([c.at("w"), "--fix", "--json"]).messages[0], /~\/w-x-y still uses the old folder, so take out of it what is only about the others\./);
});
