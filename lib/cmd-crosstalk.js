/**
 * `crosstalk [folder]` — what reaches one project from another in Claude Code, on this computer, and the settings that stop it.
 *
 * Claude Code names a project's memory after its path, with every character outside a-z, A-Z and 0-9 turned into a hyphen, so
 * `acme/api` and `acme-api` share one. claude.ai connectors and user-scope servers load in every project, a CLAUDE.md in a
 * parent folder loads in all the ones below it, and in bypass mode Claude reads the project next door. Measured on
 * Claude Code 2.1.358: https://valorbrain.si/blog/claude-code-for-agencies-keep-clients-apart/
 *
 * Reading is local and writes nothing. --fix only adds keys to each project's .claude/settings.local.json, because that file
 * counts from any subfolder and worktree of a repository, and .claude/settings.json only from its main folder. On Windows,
 * both count only from the folder where Claude Code is opened: https://code.claude.com/docs/en/settings
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { usage } from "./errors.js";
import { printJson } from "./output.js";

const DEPTH = 5;
const LONGEST_NAMED = 200; // a longer path gets a hash of its own in the name, so it doesn't collide
const NOT_PROJECTS = new Set(["node_modules", "vendor", "dist", "build", "target", "venv"]);
const SHARED = ".claude/settings.json";
const LOCAL = ".claude/settings.local.json";
const CLAUDE_MD = ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md"];
const AGENTS_MD = ["AGENTS.md", ".claude/AGENTS.md"];
const GUIDE = "https://valorbrain.si/blog/claude-code-for-agencies-keep-clients-apart/";

const home = () => process.env.HOME || homedir();
const inside = (path, folder) => path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);
/** With ~/ when it is in the home folder: what Claude Code accepts in a settings file, on any system. */
const short = (path) => (inside(path, home()) ? ["~", ...path.slice(home().length).split(sep).filter(Boolean)].join("/") : path);
const expand = (path) => (path.startsWith("~/") ? join(home(), path.slice(2)) : path);
const count = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What `read` returns, or `otherwise` when the disk refuses: a folder of somebody else's isn't a reason to stop. */
function attempt(read, otherwise) {
  try {
    return read();
  } catch {
    return otherwise;
  }
}
const stat = (path) => attempt(() => statSync(path), null);
const isDir = (path) => stat(path)?.isDirectory() ?? false;
const isFile = (path) => stat(path)?.isFile() ?? false;
/** The folder itself: no links, and on Windows no short names such as RUNNER~1. The same path when it isn't there. */
const real = (path) => attempt(() => realpathSync.native(path), path);
const isLink = (path) => attempt(() => lstatSync(path), null)?.isSymbolicLink() ?? false;
const list = (folder) => attempt(() => readdirSync(folder), []);

/** The JSON of a settings file, {} when there is none, null when it can't be read as an object. */
function readSettings(file) {
  if (!existsSync(file)) return {};
  const value = attempt(() => JSON.parse(readFileSync(file, "utf8").replace(/^\ufeff/, "") || "{}"), null);
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

/** Git's answer in `cwd`, null when it has none. A repository can name a program in core.fsmonitor: it never runs from here. */
const git = (cwd, ...args) =>
  attempt(() => execFileSync("git", ["-c", "core.fsmonitor=false", "-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(), null);
const isRepository = (path) => git(path, "rev-parse", "--git-dir") !== null;
const isTracked = (path, file) => !!git(path, "ls-files", "--", file);

/** The folder that Claude Code takes as the project: the root of the repository, the main one when `dir` is a worktree. */
export function projectRoot(dir) {
  for (let at = dir; ; at = dirname(at)) {
    const dotGit = join(at, ".git");
    const found = stat(dotGit);
    if (found?.isDirectory()) return at;
    if (found?.isFile()) {
      const target = /^gitdir:\s*(.+?)\s*$/m.exec(attempt(() => readFileSync(dotGit, "utf8"), ""))?.[1];
      const common = target && /^(.*)[/\\]worktrees[/\\][^/\\]+$/.exec(resolve(at, target))?.[1];
      return common ? (basename(common) === ".git" ? dirname(common) : common) : at;
    }
    if (dirname(at) === at) return dir;
  }
}

/** The folder in a saved conversation. It's near the start, after the summaries. */
function folderOf(transcript, buffer) {
  const fd = openSync(transcript, "r");
  try {
    for (const size of [8 * 1024, buffer.length]) {
      const cwd = /"cwd":("(?:[^"\\]|\\.)*")/.exec(buffer.toString("utf8", 0, readSync(fd, buffer, 0, size, 0)))?.[1];
      if (cwd) return JSON.parse(cwd);
    }
  } finally {
    closeSync(fd);
  }
}

/** The folders where Claude Code has been used. */
function usedFolders(config) {
  const buffer = Buffer.alloc(64 * 1024);
  const projects = join(config, "projects");
  return new Set(
    list(projects)
      .flatMap((name) => list(join(projects, name)).filter((f) => f.endsWith(".jsonl")).map((f) => join(projects, name, f)))
      .map((file) => attempt(() => folderOf(file, buffer), undefined))
      .filter(Boolean),
  );
}

/** The Git repositories in a folder, through links too. It doesn't look inside a repository for another one. */
function repositories(folder, depth = DEPTH, seen = new Set()) {
  const at = real(folder);
  if (seen.has(at)) return [];
  seen.add(at);
  if (existsSync(join(at, ".git"))) return [real(projectRoot(at))];
  if (depth === 0) return [];
  return list(at)
    .filter((name) => !name.startsWith(".") && !NOT_PROJECTS.has(name) && isDir(join(at, name)))
    .flatMap((name) => repositories(join(at, name), depth - 1, seen));
}

/** The notes in a memory. An index with something in it counts when it's all there is. */
function notesIn(memory) {
  const files = attempt(() => readdirSync(memory, { recursive: true }), []).map(String).filter((f) => f.endsWith(".md"));
  return files.filter((f) => basename(f) !== "MEMORY.md").length || (stat(join(memory, "MEMORY.md"))?.size ? 1 : 0);
}

/** Where Claude Code keeps things on this computer, and what it takes from the environment. */
function computer(platform) {
  const env = process.env;
  const config = env.CLAUDE_CONFIG_DIR || join(home(), ".claude");
  const inode = stat(config)?.ino;
  return {
    config,
    user: readSettings(join(config, "settings.json")) ?? {},
    state: readSettings(env.CLAUDE_CONFIG_DIR ? join(config, ".claude.json") : join(home(), ".claude.json")) ?? {},
    // one name for every project, when somebody chose it
    name: (env.CLAUDE_CONFIG_DIR && env.CLAUDE_CODE_PROJECT_DIR_NAME) || null,
    memory: { 0: true, 1: false }[env.CLAUDE_CODE_DISABLE_AUTO_MEMORY],
    connectors: env.ENABLE_CLAUDEAI_MCP_SERVERS !== "false",
    localOnlyWhereOpened: platform === "win32",
    // on a disk that ignores case, Acme-api and acme-api are one folder
    key: inode && stat(config.toUpperCase())?.ino === inode && stat(config.toLowerCase())?.ino === inode ? (path) => path.toLowerCase() : (path) => path,
  };
}

/**
 * What Claude Code does in one project, from the three settings files. `*AtRoot`: closed only when it's opened in the main
 * folder. `opened`: the other folders of the project where it has been opened.
 */
function readProject(path, opened, { config, user, name, memory, connectors, localOnlyWhereOpened }) {
  const shared = readSettings(join(path, SHARED)) ?? {};
  const local = readSettings(join(path, LOCAL)) ?? {};
  const first = (read) => [local, shared, user].map(read).find((v) => v !== undefined);
  const off = (s) => s.disableClaudeAiConnectors === true;
  const blocks = (s) => s.permissions?.blockReadsOutsideWorkingDirectories === true;
  const chosen = first((s) => s.autoMemoryDirectory);
  const blocked = [local, shared, user].some(blocks);
  // With the block on, Claude Code has no memory in a folder that came with the repository.
  const cameWithIt = local.autoMemoryDirectory ? () => isLink(join(path, ".claude")) || !isRepository(path) || isTracked(path, LOCAL) : () => !!shared.autoMemoryDirectory;
  const remembers = memory ?? first((s) => s.autoMemoryEnabled) !== false;
  const lost = remembers && blocked && !!chosen && cameWithIt();
  const byName = path.length > LONGEST_NAMED && !name ? null : join(config, "projects", name ?? path.replace(/[^a-zA-Z0-9]/g, "-"), "memory");
  return {
    path,
    there: isDir(path),
    memory: !remembers || lost ? null : chosen ? expand(chosen) : byName,
    lost,
    connectors: connectors && ![local, user].some(off),
    connectorsAtRoot: off(shared),
    reads: ![local, user].some(blocks),
    readsAtRoot: blocks(shared),
    uncovered: localOnlyWhereOpened ? [...new Set(opened.map(real))].filter((folder) => folder !== path && isDir(folder)) : [],
  };
}

/** The instruction files outside the projects that load in more than one of them. */
function instructionsAbove(projects, config) {
  const has = (folder, names) => names.map((f) => join(folder, f)).filter((f) => f !== join(config, "CLAUDE.md") && isFile(f));
  const above = new Map();
  for (const { path } of projects) {
    const folders = [];
    for (let at = path; dirname(at) !== at; at = dirname(at)) folders.push(at);
    const own = folders.some((f) => has(f, CLAUDE_MD).length); // then Claude Code doesn't read AGENTS.md
    for (const file of folders.slice(1).flatMap((f) => has(f, own ? CLAUDE_MD : AGENTS_MD))) above.set(file, (above.get(file) ?? 0) + 1);
  }
  const everywhere = [join(config, "CLAUDE.md")].filter((f) => stat(f)?.size);
  if (attempt(() => readdirSync(join(config, "rules"), { recursive: true }), []).some((f) => String(f).endsWith(".md"))) everywhere.push(join(config, "rules"));
  return [...[...above].filter(([, n]) => n > 1).map(([file, n]) => ({ file, projects: n })), ...everywhere.map((file) => ({ file, projects: projects.length }))];
}

/** What crosses between the projects of `folder`, or between all the ones that Claude Code knows. */
export function inspect(folder, platform = process.platform) {
  const here = computer(platform);
  const linked = new Set(folder ? repositories(folder) : []);
  const known = new Map([...linked].map((root) => [root, []]));
  for (const used of usedFolders(here.config)) {
    const root = real(projectRoot(used));
    known.set(root, [...(known.get(root) ?? []), used]);
  }
  const all = [...known.keys()].sort().map((path) => readProject(path, known.get(path), here));
  const asked = all.filter((p) => p.there && (!folder || inside(p.path, folder) || linked.has(p.path)));
  // Claude Code opened in the folder that holds the projects: that session is about all of them.
  const above = asked.filter((p) => asked.filter((q) => q !== p && inside(q.path, p.path)).length > 1);
  const projects = asked.filter((p) => !above.includes(p));

  const groups = new Map();
  for (const p of all) if (p.memory) groups.set(here.key(p.memory), [...(groups.get(here.key(p.memory)) ?? []), p]);
  const memories = [...groups.values()].filter((group) => group.length > 1 && group.some((p) => projects.includes(p)));
  return { here, all, above, projects, memories, instructions: projects.length ? instructionsAbove(projects, here.config) : [] };
}

/** The same, with what a person or a script needs to read. */
function report({ here, above, projects, memories, instructions }) {
  const paths = (group) => group.map((p) => p.path);
  return {
    config: here.config,
    projects: paths(projects),
    above: paths(above),
    memories: memories.map((group) => ({ memory: group[0].memory, notes: notesIn(group[0].memory), projects: paths(group), gone: paths(group.filter((p) => !p.there)) })),
    without_memory: paths(projects.filter((p) => p.lost)),
    connectors: {
      names: (here.state.claudeAiMcpEverConnected ?? []).map((n) => String(n).replace(/^claude\.ai /, "")),
      projects: paths(projects.filter((p) => p.connectors)),
      off_only_in_main_folder: paths(projects.filter((p) => p.connectors && p.connectorsAtRoot)),
    },
    servers: Object.keys(here.state.mcpServers ?? {}),
    plugins: Object.entries(here.user.enabledPlugins ?? {}).filter(([, on]) => on).map(([name]) => name.split("@")[0]),
    instructions,
    files: { projects: paths(projects.filter((p) => p.reads)), off_only_in_main_folder: paths(projects.filter((p) => p.reads && p.readsAtRoot)) },
    settings_not_read_in: projects.flatMap((p) => p.uncovered),
  };
}

/** Why --fix leaves a project's settings alone, or null. Nothing was written when it answers. */
function reasonToSkip(project) {
  const file = join(project, LOCAL);
  if (isLink(dirname(file)) || isLink(file)) return "it's a link to another place";
  if (existsSync(dirname(file)) && !isDir(dirname(file))) return ".claude is a file";
  if (attempt(() => (existsSync(file) ? readFileSync(file) : ""), null) === null) return "it can't be read";
  if (readSettings(file) === null) return "it isn't valid JSON";
  if (isTracked(project, LOCAL)) return "Git tracks it, and this file is for one person. Take it out of the repository first, with git rm --cached and a commit. When your teammates pull that commit, Git deletes their copy";
  return null;
}

/** Adds keys to a settings file and keeps the rest, with its indentation and line endings. */
function addSettings(file, keys) {
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const { permissions, ...rest } = keys;
  const settings = { ...readSettings(file), ...rest };
  if (permissions) settings.permissions = { ...settings.permissions, ...permissions };
  const json = `${JSON.stringify(settings, null, /^[ \t]+(?=")/m.exec(text)?.[0] ?? 2)}\n`;
  mkdirSync(dirname(file), { recursive: true });
  const partial = `${file}.${process.pid}.tmp`;
  writeFileSync(partial, text.includes("\r\n") ? json.replaceAll("\n", "\r\n") : json, { mode: stat(file)?.mode });
  renameSync(partial, file);
}

/** Tells this clone's Git to ignore the local settings, when nothing does yet. */
function keepOutOfGit(project) {
  if (!isRepository(project) || git(project, "check-ignore", "--", LOCAL)) return;
  const exclude = resolve(project, git(project, "rev-parse", "--git-path", "info/exclude"));
  mkdirSync(dirname(exclude), { recursive: true });
  const unfinished = existsSync(exclude) && /[^\n]$/.test(readFileSync(exclude, "utf8"));
  appendFileSync(exclude, `${unfinished ? "\n" : ""}${LOCAL}\n`);
}

/** A memory folder for each project that shares one, with names that can't be confused, and never one that is in use. */
function ownMemories({ here, all, memories }, inScope) {
  const taken = new Set(all.map((p) => p.memory && here.key(p.memory)));
  const own = new Map();
  for (const group of memories) {
    let base = dirname(group[0].path);
    while (!group.every((p) => inside(p.path, base)) && dirname(base) !== base) base = dirname(base);
    for (const { path } of group.filter(inScope)) {
      // two disks have no folder in common: then relative() answers with the whole path
      const name = relative(base, path).split(/[\\/:]+/).filter(Boolean).join("__") || basename(path);
      const candidate = (n) => join(here.config, "memory", n === 1 ? name : `${name}-${n}`);
      let n = 1;
      while (taken.has(here.key(candidate(n))) || list(candidate(n)).length) n++;
      taken.add(here.key(candidate(n)));
      own.set(path, candidate(n));
    }
  }
  return own;
}

/** What --fix changes in each project, decided before anything is written. */
function plan(found, folder, only) {
  const wants = (what) => !only || only.includes(what);
  const inScope = (p) => p.there && !found.above.includes(p) && (!folder || inside(p.path, folder));
  const own = wants("memory") ? ownMemories(found, inScope) : new Map();
  const changes = [];
  const skipped = [];
  for (const p of new Set([...found.memories.flat(), ...found.projects].filter(inScope))) {
    const file = join(p.path, LOCAL);
    const keys = {};
    const shared = readSettings(join(p.path, SHARED)) ?? {};
    const local = readSettings(file) ?? {};
    if (own.has(p.path)) keys.autoMemoryDirectory = short(own.get(p.path));
    if (wants("connectors") && p.connectors) keys.disableClaudeAiConnectors = true;
    if (wants("files") && p.reads) keys.permissions = { blockReadsOutsideWorkingDirectories: true };
    const willBlock = keys.permissions || !p.reads || p.readsAtRoot;
    const chosen = keys.autoMemoryDirectory ?? local.autoMemoryDirectory;
    // The folder that the repository chose stops working with the block, unless the local file says it too.
    if (willBlock && !chosen && shared.autoMemoryDirectory && (keys.permissions || wants("memory"))) keys.autoMemoryDirectory = shared.autoMemoryDirectory;
    if (!Object.keys(keys).length) continue;
    const reason = reasonToSkip(p.path);
    if (reason) {
      skipped.push({ file, reason });
      own.delete(p.path);
      continue;
    }
    // Without Git, the block and a memory folder of its own don't go together: the memory comes first, and a block that is there stays.
    if ((keys.autoMemoryDirectory ?? chosen) && willBlock && !isRepository(p.path)) {
      const closed = !p.reads || p.readsAtRoot;
      const why = "because this folder isn't a Git repository, and there Claude Code has no memory in a folder of its own with the outside files closed. After a git init it can have both";
      if (keys.permissions && !closed) skipped.push({ file, reason: `the outside files stay open, ${why}` });
      delete keys.permissions;
      if (closed && keys.autoMemoryDirectory) {
        delete keys.autoMemoryDirectory;
        own.delete(p.path);
        skipped.push({ file, reason: `it keeps the shared memory, ${why}` });
      }
    }
    if (Object.keys(keys).length) changes.push({ project: p.path, file, keys });
  }
  const moves = found.memories
    .map((group) => ({
      from: group[0].memory,
      notes: notesIn(group[0].memory),
      to: Object.fromEntries(group.filter((p) => own.has(p.path)).map((p) => [p.path, own.get(p.path)])),
      stay: group.filter((p) => p.there && !own.has(p.path)).map((p) => p.path),
    }))
    .filter((m) => m.notes && Object.keys(m.to).length);
  const outside = [...new Set([...found.memories.flat(), ...found.projects])].filter((p) => p.there && !inScope(p) && !found.above.includes(p)).map((p) => p.path);
  return { changes, skipped, moves, outside };
}

const sortNotes = ({ from, to, stay }) =>
  `Read each note in ${short(from)}. ${Object.entries(to).map(([project, folder]) => `Copy the ones about ${short(project)} to ${short(folder)}.`).join(" ")} If a note mixes projects, keep in each copy only what is about that one. Write a MEMORY.md index in each new folder${stay.length ? `. ${stay.map(short).join(" and ")} still ${stay.length > 1 ? "use" : "uses"} the old folder, so take out of it what is only about the others` : ", and leave the old one as it is"}. Then tell me which notes mixed projects and which ones you were not sure about.`;

function printReport(found, folder) {
  const total = found.projects.length;
  const line = (mark, title, text, details = []) => {
    console.log(`  ${mark} ${title.padEnd(13)}${text}`);
    for (const d of details) console.log(`${" ".repeat(19)}${d}`);
  };
  const onlyAtRoot = (paths) => (paths.length ? [`${count(paths.length, "project")} set it in ${SHARED}, which doesn't count when Claude Code is opened in a subfolder`] : []);
  console.log(`Claude Code: ${count(total, "project")}${folder ? ` in ${short(folder)}` : " on this computer"}${process.env.CLAUDE_CONFIG_DIR ? `, with the settings of ${short(found.config)}` : ""}\n`);
  for (const p of found.above) line("✗", "Opened above", `Claude Code has been used in ${short(p)}, where it sees all of its projects`);
  if (!found.memories.length) line("✓", "Memory", total > 1 ? "no two projects share one" : "it doesn't share one");
  for (const m of found.memories) line("✗", "Memory", `${m.projects.length} projects share one, with ${count(m.notes, "note")}:`, m.projects.map((p) => `${short(p)}${m.gone.includes(p) ? " (no longer there)" : ""}`));
  for (const p of found.without_memory) line("✗", "Memory", `off in ${short(p)}: with the outside files closed, Claude Code only uses a memory folder chosen in a ${LOCAL} that Git doesn't track, in a Git repository`);
  const { names, projects } = found.connectors;
  if (!projects.length) line("✓", "Connectors", "off in every project");
  else if (names.length) line("✗", "Connectors", `${names.join(", ")}: from your claude.ai account, in ${count(projects.length, "project")}`, onlyAtRoot(found.connectors.off_only_in_main_folder));
  else line("·", "Connectors", `none used here yet. One that you add on claude.ai loads in ${count(projects.length, "project")}`);
  if (found.servers.length) line("✗", "Servers", `${found.servers.join(", ")}: added with --scope user, in every project`);
  else line("✓", "Servers", "none added for every project");
  if (found.plugins.length) line("·", "Plugins", `${found.plugins.join(", ")}: on in every project, with the servers and skills that they bring`);
  if (!found.instructions.length) line("✓", "Instructions", "no CLAUDE.md or AGENTS.md above two projects");
  for (const i of found.instructions) line("✗", "Instructions", `${short(i.file)} loads in ${count(i.projects, "project")}`);
  if (found.files.projects.length) line("✗", "Files", `in bypass mode, Claude can read what is outside the project, in ${count(found.files.projects.length, "project")}`, onlyAtRoot(found.files.off_only_in_main_folder));
  else line("✓", "Files", total > 1 ? "no project reads what is outside it" : "it doesn't read what is outside it");
  if (found.settings_not_read_in.length) line("✗", "Subfolders", `on Windows, ${LOCAL} only counts in the folder where Claude Code is opened, and it has been opened here:`, found.settings_not_read_in.map(short));
}

export async function cmdCrosstalk({ flags, positionals }, { json }) {
  const asked = positionals[0] ? resolve(expand(positionals[0])) : null;
  if (asked && !isDir(asked)) throw usage(`not a folder: ${positionals[0]}`, "not_a_folder");
  const folder = asked && real(asked);
  const only = flags["--only"];
  for (const flag of ["--only", "--dry-run"]) if (flags[flag] && !flags["--fix"]) throw usage(`${flag} goes with --fix`, "missing_flag", { flag: "--fix" });
  if (flags["--fix"] && !folder && !(only && only.every((o) => o === "memory"))) throw usage("--fix needs the folder that holds the projects, because it turns your connectors off in all of them: crosstalk ~/clients --fix", "missing_folder");

  const found = inspect(folder);
  if (!found.projects.length) {
    if (json) return printJson({ ok: true, projects: [], note: "no projects found" });
    console.log(folder ? `No Git repositories in ${short(folder)}, and Claude Code hasn't been used there.` : "Claude Code has no saved conversations on this computer. Give a folder: crosstalk ~/clients");
    return;
  }

  if (!flags["--fix"]) {
    const seen = report(found);
    if (json) return printJson({ ok: true, ...seen });
    printReport(seen, folder);
    console.log("\nNothing was changed.");
    if (seen.memories.length || seen.connectors.projects.length || seen.files.projects.length) {
      console.log(`To give each project its own memory, and turn the connectors and the outside files off in them:\n  npx @valorbrain/cli crosstalk ${folder ? short(folder) : "<folder>"} --fix --dry-run    then without --dry-run`);
    }
    if (seen.servers.length) console.log("To keep a server in one project: `claude mcp remove <name> --scope user`, then `claude mcp add` in that project's folder.");
    console.log(`\nWhat each line means: ${GUIDE}`);
    return;
  }

  const dryRun = !!flags["--dry-run"];
  const { changes, skipped, moves, outside } = plan(found, folder, only);
  if (!dryRun) {
    for (const { project, file, keys } of changes) {
      addSettings(file, keys);
      keepOutOfGit(project);
    }
  }
  if (json) return printJson({ ok: true, dry_run: dryRun, changed: changes, skipped, outside, messages: moves.map(sortNotes) });
  if (!changes.length && !skipped.length) console.log("Nothing to change.");
  if (changes.length) console.log(dryRun ? "[dry-run] It would add this, and keep the other settings:" : "Added, with the other settings kept:");
  for (const { file, keys } of changes) console.log(`  ${short(file)}\n    ${JSON.stringify(keys)}`);
  for (const s of skipped) console.log(`\n  ${short(s.file)}: ${s.reason}.`);
  for (const p of outside) console.log(`\n  ${short(p)} is outside the folder, so it wasn't changed.`);
  for (const m of moves) console.log(`\n${short(m.from)} has ${count(m.notes, "note")} from more than one project, and the new folders start empty. To sort the notes, open Claude Code outside these projects and send:\n\n  ${sortNotes(m)}`);
  if (changes.some((c) => c.keys.permissions)) console.log("\nOpen Claude Code in each project's main folder: with the outside files off, it can't read the rest of the project from a subfolder.");
  if (changes.length && !dryRun) console.log("Sessions that are open keep the old settings until you restart them.");
}
