import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// packages/valorbrain is the CLI under the unscoped name. It has no release of
// its own when the CLI has one, so what can break it is a change here: a moved
// bin, an `exports` map that hides it, or a version outside its range.

const root = fileURLToPath(new URL("..", import.meta.url));
const pkgDir = join(root, "packages", "valorbrain");
const cli = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));

/** The package as npm installs it, with this checkout as its @valorbrain/cli. */
function installed(t) {
  const dir = mkdtempSync(join(tmpdir(), "valorbrain-unscoped-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(pkgDir, dir, { recursive: true });
  mkdirSync(join(dir, "node_modules", "@valorbrain"), { recursive: true });
  symlinkSync(root, join(dir, "node_modules", "@valorbrain", "cli"), "dir");
  return (...args) => execFileSync(process.execPath, [join(dir, pkg.bin.valorbrain), ...args], { encoding: "utf8" });
}

test("valorbrain (unscoped): runs this CLI, arguments included", (t) => {
  const run = installed(t);
  assert.equal(run("--version").trim(), cli.version);
  assert.equal(JSON.parse(run("help", "--json")).name, "@valorbrain/cli");
});

test("valorbrain (unscoped): its range takes the version of the CLI in this repo", () => {
  const range = pkg.dependencies["@valorbrain/cli"].match(/^>=(\d+)\.(\d+)\.(\d+) <(\d+)$/);
  assert.ok(range, `range changed shape: ${pkg.dependencies["@valorbrain/cli"]}`);
  const [minMajor, minMinor, minPatch, below] = range.slice(1).map(Number);
  const [major, minor, patch] = cli.version.split(".").map(Number);
  assert.ok(major < below, `${cli.version} is out of range: widen it and publish packages/valorbrain again`);
  const atLeast = major - minMajor || minor - minMinor || patch - minPatch;
  assert.ok(atLeast >= 0, `${cli.version} is below the range`);
});

test("valorbrain (unscoped): nothing runs on install", () => {
  assert.equal(pkg.scripts, undefined);
  assert.deepEqual(Object.keys(pkg.dependencies), ["@valorbrain/cli"]);
});
