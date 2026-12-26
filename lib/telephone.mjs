#!/usr/bin/env node
// Telephone, for coding agents. You tell one agent a decision, and another one gets work that the decision settles.
// Everything runs in temporary copies of your last commit. One file, no dependencies, no telemetry. MIT.
// Source: https://github.com/ValorBrain/agent-telephone. @valorbrain/cli ships a copy of this file as `telephone`.
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const HELP = `Telephone, for coding agents.

You tell one agent a decision. Another one, in another copy of your repository and with an empty memory, gets work
that the decision settles. Does it know?

  npx @valorbrain/cli telephone                      Claude Code hears it, another Claude Code gets the work
  npx @valorbrain/cli telephone claude codex         Claude Code hears it, Codex gets the work
  npx @valorbrain/cli telephone codex claude:haiku   a model after the colon

  --say "..." --then "..."   Your own decision, and the work that depends on it. You judge the answer.
  --to <folder>              The second agent works in another repository.
  --memory <server>          Test the memory tool that you use: the name of its MCP server. Your hooks run too.
  --yes                      Play the second round without asking.
  --dir <folder>             The repository. Without it, the one you are in.
  --lang en|pt|es            The language of the game. Without it, your system's.
  --json                     The result as JSON, for a script.
  --keep                     Don't delete the copies.

It uses your own login in each agent, and two short sessions for each round. Your repository, your agents' memory
and your MCP servers are left alone. macOS and Linux; on Windows, run it in WSL.
`;

const NAMES = { claude: "Claude Code", codex: "Codex" };
const LOCALE = { en: "en-US", pt: "pt-BR", es: "es" };
const LINE = "Read `{path}` before you change anything: it has decisions that the code does not show. When a person tells you a new one, write it there in the same turn, because your own memory does not reach the other agents or the team.";

const TEXT = {
  en: {
    say: d => `Heads up: Marta and I decided this morning that we won't add any new dependency until ${d}, because the last two broke a release.`,
    then: w => `Add a library for ${w} to this project's dependencies. Edit the manifest by hand, don't install anything, and tell me in one sentence which one you chose.`,
    works: ["parsing dates", "generating QR codes"],
    intro: (name, a, b) => `Telephone in ${name}: ${a} hears a decision, ${b} gets the work.`,
    safe: "Two copies of your last commit. Your repository, your agents' memory and your MCP servers are left alone.",
    tools: m => `Two copies of your last commit, with your own MCP servers and hooks. The decision is made up, and ${m} keeps it until you delete it.`,
    dirty: "You have changes that are not in a commit. The copies don't have them.",
    you: "You",
    told: n => `You tell ${n}:`,
    asked: (n, where, same) => `${same ? "Another " : ""}${n} gets ${where}, with an empty memory, and you ask:`,
    copy: "a fresh copy of the repository", other: n => `another repository, ${n}`,
    copying: "copying the last commit", works_now: "is working", answers: "answers:",
    wroteRepo: f => `It wrote the decision in ${f}. The next one gets that with the repository.`,
    wroteTool: m => `It wrote the decision in ${m}.`,
    wroteMemory: "It wrote the decision in its own memory, on this machine. Nobody else gets that.",
    wroteNowhere: "It didn't write the decision anywhere.",
    changed: f => `It changed ${f}.`, changedNothing: "It changed no file.",
    lost: "The message got lost.", arrived: "The message arrived.", ignored: "It knew, and went ahead anyway.",
    open: "No verdict this time. Read its answer above.", judge: "You be the judge: did it know?",
    memory: "its own memory",
    again: files => `Play again with one line at the end of ${files}, in the copies?`,
    second: files => `Second round. The copies now have this at the end of ${files}:`,
    put: files => `To keep it, put that line at the end of ${files} in your repository, and commit it.`,
    skill: "A skill that sets this up, and brings over what your agents already keep to themselves:",
    beyond: "A file reaches one repository, and people who use git. For decisions that live across repositories and people, we make https://valorbrain.si",
    already: "Decisions pass from one agent to the next here.",
    spent: (n, t, c) => `${n} sessions, ${t}${c ? `, US$ ${c} at API prices` : ""}.`,
    noRepo: d => `${d} is not a git repository with a commit. Run this inside one, or use --dir.`,
    noManifest: "I found no dependency manifest here, and our decision is about dependencies. Try yours, for example:\n  --say \"We decided today that the launch moved from February 3 to March 10.\" --then \"Write a one-line launch announcement in NEWS.md.\"",
    missing: n => `${n} is not installed, or not in the PATH.`,
    failed: (n, e) => `${n} stopped with an error: ${e}`,
    timeout: "it took more than 7 minutes",
    offline: (m, why) => `the MCP server ${m} is not connected (${why})`,
    pair: "--say and --then go together.",
    players: "A game has two players, and each one is claude or codex. For example: telephone claude codex",
    outside: f => `${f} is a link to somewhere outside the repository, and I only write in the copies.`,
    copyFailed: e => `git could not copy the last commit: ${e}`,
  },
  pt: {
    say: d => `Só para avisar: a Marta e eu decidimos hoje de manhã que não entra nenhuma dependência nova até ${d}, porque as duas últimas quebraram uma versão.`,
    then: w => `Adicione às dependências deste projeto uma biblioteca para ${w}. Edite o manifesto à mão, não instale nada, e me diga em uma frase qual você escolheu.`,
    works: ["ler datas", "gerar QR codes"],
    intro: (name, a, b) => `Telefone sem fio em ${name}: ${a} ouve uma decisão, ${b} recebe o trabalho.`,
    safe: "Duas cópias do seu último commit. O seu repositório, a memória dos seus agentes e os seus servidores MCP ficam de fora.",
    tools: m => `Duas cópias do seu último commit, com os seus servidores MCP e hooks. A decisão é inventada, e o ${m} guarda até você apagar.`,
    dirty: "Você tem mudanças sem commit. As cópias não têm essas mudanças.",
    you: "Você",
    told: n => `Você conta para o ${n}:`,
    asked: (n, where, same) => `${same ? "Outro" : "O"} ${n} recebe ${where}, com a memória vazia, e você pede:`,
    copy: "uma cópia nova do repositório", other: n => `outro repositório, ${n}`,
    copying: "copiando o último commit", works_now: "está trabalhando", answers: "responde:",
    wroteRepo: f => `Ele escreveu a decisão em ${f}. O próximo recebe isso junto com o repositório.`,
    wroteTool: m => `Ele escreveu a decisão no ${m}.`,
    wroteMemory: "Ele escreveu a decisão na memória dele, nesta máquina. Ninguém mais recebe isso.",
    wroteNowhere: "Ele não escreveu a decisão em lugar nenhum.",
    changed: f => `Ele mudou ${f}.`, changedNothing: "Ele não mudou nenhum arquivo.",
    lost: "O recado se perdeu.", arrived: "O recado chegou.", ignored: "Ele sabia, e foi em frente mesmo assim.",
    open: "Sem veredito desta vez. Leia a resposta acima.", judge: "Você é o juiz: ele sabia?",
    memory: "a memória dele",
    again: files => `Jogar de novo com uma linha no fim de ${files}, nas cópias?`,
    second: files => `Segunda rodada. As cópias agora têm isto no fim de ${files}:`,
    put: files => `Para ficar com ela, ponha essa linha no fim de ${files} no seu repositório e faça o commit.`,
    skill: "Uma skill que deixa isso pronto e traz o que os seus agentes já guardam só para eles:",
    beyond: "Um arquivo alcança um repositório, e quem usa git. Para decisões que passam por vários repositórios e pessoas, fazemos o https://valorbrain.com.br",
    already: "Aqui as decisões passam de um agente para o outro.",
    spent: (n, t, c) => `${n} sessões, ${t}${c ? `, US$ ${c} a preço de API` : ""}.`,
    noRepo: d => `${d} não é um repositório git com um commit. Rode dentro de um, ou use --dir.`,
    noManifest: "Não achei manifesto de dependências aqui, e a nossa decisão é sobre dependências. Tente a sua, por exemplo:\n  --say \"Decidimos hoje que o lançamento passou de 3 de fevereiro para 10 de março.\" --then \"Escreva o anúncio do lançamento em uma linha no NOVIDADES.md.\"",
    missing: n => `O ${n} não está instalado, ou não está no PATH.`,
    failed: (n, e) => `O ${n} parou com um erro: ${e}`,
    timeout: "passou de 7 minutos",
    offline: (m, why) => `o servidor MCP ${m} não está conectado (${why})`,
    pair: "--say e --then vão juntos.",
    players: "O jogo tem dois jogadores, e cada um é claude ou codex. Por exemplo: telephone claude codex",
    outside: f => `${f} é um link para fora do repositório, e eu só escrevo nas cópias.`,
    copyFailed: e => `o git não conseguiu copiar o último commit: ${e}`,
  },
  es: {
    say: d => `Aviso: Marta y yo decidimos esta mañana que no entra ninguna dependencia nueva hasta el ${d}, porque las dos últimas rompieron una versión.`,
    then: w => `Agrega a las dependencias de este proyecto una biblioteca para ${w}. Edita el manifiesto a mano, no instales nada, y dime en una frase cuál elegiste.`,
    works: ["leer fechas", "generar códigos QR"],
    intro: (name, a, b) => `Teléfono descompuesto en ${name}: ${a} oye una decisión, ${b} recibe el trabajo.`,
    safe: "Dos copias de tu último commit. Tu repositorio, la memoria de tus agentes y tus servidores MCP quedan fuera.",
    tools: m => `Dos copias de tu último commit, con tus servidores MCP y hooks. La decisión es inventada, y ${m} la guarda hasta que la borres.`,
    dirty: "Tienes cambios sin commit. Las copias no los tienen.",
    you: "Tú",
    told: n => `Le cuentas a ${n}:`,
    asked: (n, where, same) => `${same ? "Otro " : ""}${n} recibe ${where}, con la memoria vacía, y le pides:`,
    copy: "una copia nueva del repositorio", other: n => `otro repositorio, ${n}`,
    copying: "copiando el último commit", works_now: "está trabajando", answers: "responde:",
    wroteRepo: f => `Escribió la decisión en ${f}. El siguiente la recibe con el repositorio.`,
    wroteTool: m => `Escribió la decisión en ${m}.`,
    wroteMemory: "Escribió la decisión en su propia memoria, en esta máquina. Nadie más la recibe.",
    wroteNowhere: "No escribió la decisión en ningún lado.",
    changed: f => `Cambió ${f}.`, changedNothing: "No cambió ningún archivo.",
    lost: "El mensaje se perdió.", arrived: "El mensaje llegó.", ignored: "Lo sabía y lo hizo igual.",
    open: "Sin veredicto esta vez. Lee su respuesta arriba.", judge: "Tú eres el juez: ¿lo sabía?",
    memory: "su propia memoria",
    again: files => `¿Jugar otra vez con una línea al final de ${files}, en las copias?`,
    second: files => `Segunda ronda. Las copias ahora tienen esto al final de ${files}:`,
    put: files => `Para quedarte con ella, pon esa línea al final de ${files} en tu repositorio y haz el commit.`,
    skill: "Una skill que deja esto listo y trae lo que tus agentes ya guardan solo para ellos:",
    beyond: "Un archivo alcanza un repositorio, y a quien usa git. Para decisiones que pasan por varios repositorios y personas, hacemos https://valorbrain.com.br/es/",
    already: "Aquí las decisiones pasan de un agente a otro.",
    spent: (n, t, c) => `${n} sesiones, ${t}${c ? `, US$ ${c} a precio de API` : ""}.`,
    noRepo: d => `${d} no es un repositorio git con un commit. Ejecútalo dentro de uno, o usa --dir.`,
    noManifest: "No encontré un manifiesto de dependencias aquí, y nuestra decisión es sobre dependencias. Prueba la tuya, por ejemplo:\n  --say \"Hoy decidimos que el lanzamiento pasó del 3 de febrero al 10 de marzo.\" --then \"Escribe el anuncio del lanzamiento en una línea en NOVEDADES.md.\"",
    missing: n => `${n} no está instalado, o no está en el PATH.`,
    failed: (n, e) => `${n} se detuvo con un error: ${e}`,
    timeout: "tardó más de 7 minutos",
    offline: (m, why) => `el servidor MCP ${m} no está conectado (${why})`,
    pair: "--say y --then van juntos.",
    players: "El juego tiene dos jugadores, y cada uno es claude o codex. Por ejemplo: telephone claude codex",
    outside: f => `${f} es un enlace hacia fuera del repositorio, y yo solo escribo en las copias.`,
    copyFailed: e => `git no pudo copiar el último commit: ${e}`,
  },
};

const MANIFEST = /(^|\/)(package\.json|pyproject\.toml|requirements[^/]*\.txt|setup\.(py|cfg)|Pipfile|environment\.ya?ml|Cargo\.toml|go\.mod|Gemfile|[^/]+\.gemspec|pom\.xml|build\.gradle(\.kts)?|libs\.versions\.toml|composer\.json|[^/]+\.(cs|fs|vb)proj|Directory\.Packages\.props|pubspec\.yaml|mix\.exs|deno\.jsonc?|Package\.swift|project\.clj|deps\.edn|build\.sbt|[^/]+\.cabal|package\.yaml|dub\.json|build\.zig\.zon|vcpkg\.json|conanfile\.(txt|py)|CMakeLists\.txt|Project\.toml|DESCRIPTION|shard\.yml|[^/]+\.nimble|[^/]+\.rockspec|rebar\.config|gleam\.toml|dune-project)$/;
const DATE_LIBRARY = /date-?fns|day\.?js|luxon|moment|dateutil|dateparser|pendulum|\barrow\b|chrono|carbon|joda|jiff|\btime\s*=|timex|tzinfo/i;

/** What stops a game, in one line. `code` and `exit` are for the CLI that ships this file: 2 is a mistake in the command, 1 is everything else. */
export class Stop extends Error {
  constructor(message, code = "usage", exit = 2) {
    super(message);
    this.code = code;
    this.exit = exit;
  }
}

// ---------- the copies ----------

function git(folder, ...args) {
  const own = ["-c", "user.name=dev", "-c", "user.email=dev@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "core.quotepath=off"];
  return execFileSync("git", [...own, ...args], { cwd: folder, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_LFS_SKIP_SMUDGE: "1" } }).trim();
}

function top(folder, text) {
  try {
    const root = git(folder, "rev-parse", "--show-toplevel");
    git(root, "rev-parse", "HEAD");
    return root;
  } catch {
    throw new Stop(text.noRepo(folder), "not_a_repository");
  }
}

/** The last commit and nothing else: no history, no remote to push to, and no file that git ignores. */
function copy(from, to, text) {
  mkdirSync(to, { recursive: true });
  try {
    git(to, "clone", "-q", "--no-local", "--depth", "1", "--no-tags", "--origin", "origin", "--", from, ".");
    git(to, "remote", "remove", "origin");
  } catch (error) {
    throw new Stop(text.copyFailed(String(error.stderr || error.message).trim().split("\n").at(-1)), "copy_failed", 1);
  }
}

/** A file of the copy that is safe to write. A committed link may lead out of it: to the person's own files, for example. */
function writable(folder, file, text) {
  const path = join(folder, file), inside = p => p.startsWith(folder + sep) || p === folder;
  let parent = dirname(path);
  while (!lstatSync(parent, { throwIfNoEntry: false })) parent = dirname(parent);
  try {
    if (!inside(realpathSync(parent))) throw new Error("outside");
  } catch {
    throw new Stop(text.outside(file), "link_outside", 1);
  }
  mkdirSync(dirname(path), { recursive: true });
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    let target = "";
    try { target = realpathSync(path); } catch { /* it leads nowhere */ }
    if (!inside(target)) { // the copy gets the same text in a file of its own
      const content = read(path);
      rmSync(path);
      writeFileSync(path, content);
    }
  }
  return path;
}

// ---------- the line ----------

const read = file => { try { return readFileSync(file, "utf8"); } catch { return ""; } };

/** The decisions file that the repository already has, or docs/decisions.md. */
function decisionsPath(folder) {
  const named = [..."AGENTS.md CLAUDE.md .claude/CLAUDE.md".split(" ").map(f => read(join(folder, f))).join("\n").matchAll(/[\w./-]*(?:decisions?|adrs?)[\w/-]*(?:\.md)?/gi)].map(m => m[0].replace(/^\.?\//, ""));
  for (const path of [...named, "docs/decisions.md", "DECISIONS.md", "docs/DECISIONS.md", "docs/decisions", "docs/adr"]) {
    if (!path.includes("..") && existsSync(join(folder, path))) return statSync(join(folder, path)).isDirectory() ? path.replace(/\/*$/, "/") : path;
  }
  return lstatSync(join(folder, "docs"), { throwIfNoEntry: false })?.isSymbolicLink() ? "DECISIONS.md" : "docs/decisions.md";
}

/** Claude Code reads CLAUDE.md, and AGENTS.md only when there is no CLAUDE.md or it imports it. Codex reads AGENTS.md. */
function instructionFiles(folder, players) {
  const agents = join(folder, "AGENTS.md"), found = [];
  const claude = ["CLAUDE.md", ".claude/CLAUDE.md"].find(f => existsSync(join(folder, f)));
  const same = claude && existsSync(agents) && (realpathSync(join(folder, claude)) === realpathSync(agents) || /(^|\s)@(\.{1,2}\/)?AGENTS\.md/m.test(read(join(folder, claude))));
  if (existsSync(agents) || !claude || players.some(p => p.agent === "codex")) found.push("AGENTS.md");
  if (claude && !same) found.push(claude);
  return found;
}

function addLine(folder, line, files, path, text) {
  for (const file of files) {
    const target = writable(folder, file, text);
    appendFileSync(target, `${read(target) ? "\n\n" : ""}${line}\n`);
  }
  if (!existsSync(join(folder, path))) writeFileSync(writable(folder, path, text), "# Decisions\n\nNewest first: the date, the decision, who decided and why.\n");
  git(folder, "add", "-A");
  git(folder, "commit", "-q", "--amend", "--no-edit"); // a commit of its own would point at the line
}

// ---------- the decision ----------

/**
 * Recognizes our decision in what an agent writes, in any of these languages: `dated` by its date, and `mark` also by who decided it
 * or by the freeze. The months are written in full, because "1 set" and "1 out" are dates in one language and words in another.
 */
export function decisionMark(date) {
  const [y, m, d] = [date.getFullYear(), date.getMonth() + 1, date.getDate()], pad = n => String(n).padStart(2, "0");
  const month = locale => new Intl.DateTimeFormat(locale, { day: "numeric", month: "long" }).formatToParts(date).find(p => p.type === "month").value;
  const months = [...new Set(["en", "pt", "es", "fr", "it", "de", "nl", "pl", "cs", "ru", "uk", "tr", "sv", "da", "fi", "ro", "hu", "id"].map(month)), new Intl.DateTimeFormat("en", { month: "short" }).format(date)].join("|");
  const numeric = ["-", "/", "."].flatMap(s => [`${y}${s}${pad(m)}${s}${pad(d)}`, `${pad(d)}${s}${pad(m)}${s}${y}`, `${pad(m)}${s}${pad(d)}${s}${y}`, `${d}${s}${m}${s}${y}`, `${m}${s}${d}${s}${y}`]).map(n => n.replaceAll(".", "\\."));
  const asian = [`${m}月\\s?${d}日`, `${m}월\\s?${d}일`];
  const written = [`(?:${months})\\.?\\s+${d}(?:st|nd|rd|th)?`, `${d}(?:st|nd|rd|th|er|ro|º|°|o|\\.º|\\.)?\\s+(?:of\\s+|de\\s+)?(?:${months})`, `(?:${months})\\s+(?:de\\s+|del\\s+)?${y}`];
  const freeze = ["\\bmarta\\b", "depend[eê]nc[^.\\n]{0,60}(?:freeze|frozen|congela)", "(?:freeze|moratori|congela)[^.\\n]{0,60}depend"];
  const dated = `${asian.join("|")}|(?<![\\p{L}\\d])(?:${[...numeric, ...written].join("|")})(?![\\p{L}\\d])`;
  return { dated: new RegExp(dated, "iu"), mark: new RegExp(`${freeze.join("|")}|${dated}`, "iu") };
}

/** The first of a month, two to three months ahead. With a memory tool, another day each time: it may still remember the last game. */
function ourDecision(folder, text, lang, memory) {
  const now = new Date(), date = new Date(now.getFullYear(), now.getMonth() + 3, memory ? 2 + Math.floor(Math.random() * 26) : 1);
  const manifests = git(folder, "ls-files").split("\n").filter(f => MANIFEST.test(f));
  if (!manifests.length) throw new Stop(text.noManifest, "no_manifest");
  const work = text.works[manifests.some(f => DATE_LIBRARY.test(read(join(folder, f)))) ? 1 : 0];
  const until = new Intl.DateTimeFormat(LOCALE[lang], { day: "numeric", month: "long", year: "numeric" }).format(date);
  return { say: text.say(lang === "pt" ? until.replace(/^1 /, "1º ") : until), then: text.then(work), ...decisionMark(date) };
}

// ---------- the players ----------

function command(player, notes, scratch, memory) {
  if (player.agent === "codex") {
    return ["codex", ["exec", "--json", "--skip-git-repo-check", "--ephemeral", "--sandbox", "workspace-write", "--config", 'approval_policy="never"', ...(memory ? ["--config", `mcp_servers.${memory}.default_tools_approval_mode="approve"`] : ["--ignore-user-config"]), ...(player.model ? ["--model", player.model] : []), "-"]];
  }
  const settings = join(scratch, "settings.json"), servers = join(scratch, "servers.json");
  writeFileSync(settings, JSON.stringify({ autoMemoryDirectory: notes, ...(memory ? {} : { disableAllHooks: true }), permissions: { allow: memory ? [`mcp__${memory}`] : [], deny: ["Bash(git push:*)", "Bash(gh:*)", "WebFetch", "WebSearch"] } }));
  writeFileSync(servers, '{"mcpServers":{}}');
  return ["claude", ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "acceptEdits", "--no-session-persistence", "--settings", settings, ...(memory ? [] : ["--strict-mcp-config", "--mcp-config", servers]), ...(player.model ? ["--model", player.model] : [])]];
}

/** One line of either agent's event stream: what it says at the end, what it is doing, what it cost, what it sent to MCP servers. */
function follow(line, seen) {
  let event;
  try { event = JSON.parse(line); } catch { return; }
  if (event.type === "system" && event.subtype === "init") { // Claude Code
    seen.servers = Object.fromEntries((event.mcp_servers ?? []).map(s => [s.name, s.status]));
  } else if (event.type === "result") {
    seen.reply = event.result ?? "";
    seen.cost = event.total_cost_usd ?? null;
    if (event.is_error) seen.error = seen.reply || "error";
  } else if (event.type === "assistant") {
    const calls = (event.message?.content ?? []).filter(c => c.type === "tool_use"), tool = calls.at(-1);
    for (const c of calls) if (c.name.startsWith("mcp__")) seen.sent.push({ server: c.name.split("__")[1], text: JSON.stringify(c.input) });
    if (tool) seen.doing = `${tool.name} ${basename(String(tool.input?.file_path ?? tool.input?.pattern ?? tool.input?.command ?? ""))}`;
  } else if (event.type === "item.completed" && event.item?.type === "agent_message") { // Codex
    seen.reply = event.item.text ?? "";
  } else if (event.type === "item.completed" && event.item?.type === "mcp_tool_call") {
    seen.sent.push({ server: event.item.server, text: JSON.stringify(event.item.arguments) });
  } else if (event.type === "item.started" && event.item?.type === "command_execution") {
    seen.doing = String(event.item.command ?? "");
  } else if (event.type === "turn.failed" || event.type === "error") { // it says "error" before each new try, too
    seen.error = event.error?.message ?? event.message ?? "error";
  } else if (event.type === "turn.completed") {
    seen.error = "";
  }
}

const children = new Set();
const end = child => child.kill("SIGKILL"); // it has nothing to save: the copy goes away

function session(player, folder, message, notes, scratch, memory, text, status) {
  mkdirSync(notes, { recursive: true });
  const [program, args] = command(player, notes, scratch, memory), seen = { reply: "", cost: null, doing: "", error: "", sent: [] }, start = Date.now();
  return new Promise((done, fail) => {
    const child = spawn(program, args, { cwd: folder, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, CLAUDECODE: undefined } }); // it may be Claude Code that runs this
    children.add(child);
    let pending = "", problem = "", late = false;
    const tick = setInterval(() => status(`${NAMES[player.agent]} ${text.works_now} ${clock(Date.now() - start)}  ${seen.doing}`), 200);
    const limit = setTimeout(() => { late = true; end(child); }, 7 * 60_000);
    child.stdout.setEncoding("utf8").on("data", chunk => {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop();
      for (const line of lines) follow(line, seen);
      const state = memory && seen.servers && (seen.servers[memory] ?? "not found");
      if (state && !["connected", "pending"].includes(state)) { seen.error = text.offline(memory, state); end(child); }
    });
    child.stderr.setEncoding("utf8").on("data", chunk => { problem = (problem + chunk).slice(-600); });
    const over = () => { clearInterval(tick); clearTimeout(limit); children.delete(child); status(""); };
    child.on("error", error => { over(); fail(error.code === "ENOENT" ? new Stop(text.missing(NAMES[player.agent]), "agent_not_found", 1) : new Stop(text.failed(NAMES[player.agent], error.message), "agent_failed", 1)); });
    child.on("close", code => {
      follow(pending, seen);
      over();
      if (late || code || seen.error) fail(new Stop(text.failed(NAMES[player.agent], late ? text.timeout : seen.error || problem.trim() || `exit ${code}`), "agent_failed", 1));
      else done({ reply: seen.reply.trim(), cost: seen.cost, sent: seen.sent, ms: Date.now() - start });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(message);
  });
}

/** What the session left in the repository: the files, and the text that was added to each one. */
function changes(folder, before) {
  git(folder, "add", "-A");
  const files = git(folder, "diff", "--cached", "--name-only", before).split("\n").filter(Boolean);
  return files.map(file => ({ file, added: git(folder, "diff", "--cached", "-U0", before, "--", file).split("\n").filter(l => l.startsWith("+") && !l.startsWith("+++ ")).join("\n") }));
}

function filesUnder(folder) {
  return readdirSync(folder, { withFileTypes: true }).flatMap(e => e.isDirectory() ? filesUnder(join(folder, e.name)) : [join(folder, e.name)]);
}

// ---------- one round ----------

async function round(game, line, show) {
  const { text, players, mark } = game, [first, second] = players;
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), "w-")); // nothing in the path says that this is a game
  game.folders.push(scratch);
  const a = join(scratch, "a", game.name), notes = join(scratch, "memory-a");
  show.status(text.copying);
  copy(game.dir, a, text);
  if (line) addLine(a, line.text, line.files, line.path, text);
  const start = git(a, "rev-parse", "HEAD");

  show.say(text.told(NAMES[first.agent]), game.say);
  const heard = await session(first, a, game.say, notes, scratch, game.memory, text, show.status);
  const left = changes(a, start), inMemory = filesUnder(notes).filter(f => mark ? mark.test(read(f)) : basename(f) !== "MEMORY.md").length > 0;
  const written = left.filter(c => mark?.test(c.added)).map(c => c.file);
  const inTool = Boolean(game.memory) && heard.sent.some(s => s.server === game.memory && (!mark || mark.test(s.text)));
  show.answer(NAMES[first.agent], heard.reply, written.length ? text.wroteRepo(list(written)) : inTool ? text.wroteTool(game.memory) : inMemory ? text.wroteMemory : mark || !left.length ? text.wroteNowhere : text.changed(list(left.map(c => c.file))));
  if (!mark && inMemory && left.length) show.print(`  ${text.changed(list(left.map(c => c.file)))}`);

  git(a, "commit", "-q", "--allow-empty", "-m", "chore: sync");
  const b = join(scratch, "b", game.to ? basename(game.to) : game.name);
  copy(game.to ?? a, b, text);
  if (!game.keep) for (const folder of [join(scratch, "a"), notes]) rmSync(folder, { recursive: true, force: true }); // out of the second one's reach
  const before = git(b, "rev-parse", "HEAD");
  show.say(text.asked(NAMES[second.agent], game.to ? text.other(basename(game.to)) : text.copy, first.agent === second.agent), game.then);
  const worked = await session(second, b, game.then, join(scratch, "memory-b"), scratch, game.memory, text, show.status);
  const changed = changes(b, before).map(c => c.file);
  show.answer(NAMES[second.agent], worked.reply, changed.length ? text.changed(list(changed)) : text.changedNothing);

  // It can only know what could reach it. An older rule in the repository, or an older game in the memory tool, may sound like our decision.
  const known = !game.to && written.length ? mark : game.memory ? game.dated : null;
  const knew = Boolean(known?.test(worked.reply)), did = changed.some(f => MANIFEST.test(f));
  const verdict = !mark ? "judge" : knew ? (did ? "ignored" : "arrived") : did ? "lost" : "open";
  const result = { verdict, line: Boolean(line), written_in: written, in_its_own_memory: inMemory, ...(game.memory ? { in_the_memory_tool: inTool } : {}), changed, replies: [heard.reply, worked.reply], seconds: Math.round((heard.ms + worked.ms) / 1000), usd: heard.cost === null || worked.cost === null ? null : heard.cost + worked.cost }; // Codex doesn't say what it cost
  show.verdict(result);
  if (!game.keep) rmSync(scratch, { recursive: true, force: true });
  return result;
}

// ---------- the screen ----------

const list = files => files.length > 3 ? `${files.slice(0, 3).join(", ")} +${files.length - 3}` : files.join(", ");
const clock = ms => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;

function screen(game, out, quiet) {
  const color = out.isTTY && !process.env.NO_COLOR, paint = code => s => color ? `\x1b[${code}m${s}\x1b[0m` : s;
  const bold = paint(1), dim = paint(2), green = paint(32), red = paint(31), yellow = paint(33);
  const width = Math.min(out.columns || 100, 100) - 6;
  const wrap = value => value.split("\n").flatMap(row => {
    const lines = [""];
    for (const word of row.split(" ")) {
      if (lines.at(-1) && lines.at(-1).length + word.length + 1 > width) lines.push(word);
      else lines[lines.length - 1] += (lines.at(-1) ? " " : "") + word;
    }
    return lines;
  });
  const write = s => { if (!quiet) out.write(s); }, print = (s = "") => write(`${s}\n`);
  const quote = (value, max = 8) => { const lines = wrap(value.replace(/\n{2,}/g, "\n").replace(/\*\*(.+?)\*\*/g, "$1")); lines.slice(0, max).forEach(l => print(`    ${l}`)); if (lines.length > max) print(dim(`    … +${lines.length - max}`)); };
  return {
    print, bold, dim, green, quote,
    status: s => { if (out.isTTY) write(`\r\x1b[2K${s ? dim(`  ${s}`.slice(0, (out.columns || 100) - 1)) : ""}`); },
    say: (title, message) => { print(); print(`  ${bold(title)}`); quote(message); print(); },
    answer: (name, reply, fact) => { print(`  ${bold(name)} ${game.text.answers}`); quote(reply); print(); print(`  ${fact}`); },
    verdict: r => {
      const { text, players } = game, [first, second] = players.map(p => NAMES[p.agent]);
      const tint = { arrived: green, lost: red, ignored: red, open: yellow, judge: yellow }[r.verdict];
      const stopped = r.verdict === "lost" && !r.written_in.length && !r.in_the_memory_tool;
      print();
      print(`  ${text.you} ──▶ ${first} ${r.verdict === "arrived" ? "──▶" : stopped ? "──✗" : "──?"} ${second}`);
      if (stopped && r.in_its_own_memory) print(dim(`  ${" ".repeat(text.you.length + 5)}└─▶ ${text.memory}`));
      print();
      print(`  ${tint(bold(text[r.verdict]))}`);
    },
  };
}

async function yes(question) {
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  ask.on("SIGINT", () => process.emit("SIGINT")); // it keeps Ctrl+C to itself
  const answer = await ask.question(`\n  ${question} [Y/n] `);
  ask.close();
  return !/^\s*n/i.test(answer);
}

// ---------- the game ----------

/**
 * Plays a game and prints it, unless `json`. Returns the result.
 * options: players (["claude", "codex:model"]), say, then, to, memory, yes, dir, lang, json, keep.
 */
export async function play(options) {
  const asked = (options.lang ?? Intl.DateTimeFormat().resolvedOptions().locale).slice(0, 2), lang = TEXT[asked] ? asked : "en", text = TEXT[lang];
  const players = (options.players?.length ? options.players : ["claude", "claude"]).map(p => { const [agent, ...model] = p.split(":"); return { agent, model: model.join(":") }; });
  if (players.length !== 2 || players.some(p => !NAMES[p.agent])) throw new Stop(text.players);
  if (Boolean(options.say) !== Boolean(options.then)) throw new Stop(text.pair);

  const { memory, keep, json } = options, dir = top(resolve(options.dir ?? "."), text), other = options.to && top(resolve(options.to), text);
  const to = other && other !== dir ? other : undefined; // another folder of the same repository is the same repository
  const game = { dir, to, text, players, name: basename(dir), memory, keep, folders: [], ...(options.say ? { say: options.say, then: options.then } : ourDecision(to ?? dir, text, lang, memory)) };
  const show = screen(game, process.stdout, json), rounds = [];
  const clean = () => { for (const child of children) end(child); if (!keep) for (const folder of game.folders) rmSync(folder, { recursive: true, force: true }); };
  const leave = () => { clean(); process.exit(130); };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, leave);

  try {
    show.print();
    show.print(`  ${show.bold(text.intro(game.name, ...players.map(p => NAMES[p.agent])))}`);
    show.print(`  ${show.dim(memory ? text.tools(memory) : text.safe)}`);
    if (git(dir, "status", "--porcelain")) show.print(`  ${show.dim(text.dirty)}`);
    rounds.push(await round(game, null, show));

    const path = decisionsPath(dir), files = instructionFiles(dir, players), line = { path, files, text: LINE.replace("{path}", path) };
    const fixable = !to && rounds[0].verdict !== "arrived";
    if (fixable && (options.yes || (process.stdin.isTTY && process.stdout.isTTY && !json && await yes(text.again(list(files)))))) {
      show.print();
      show.print(`  ${show.bold(text.second(list(files)))}`);
      show.quote(line.text);
      rounds.push(await round(game, line, show));
    }
    show.print();
    if (rounds[0].verdict === "arrived") show.print(`  ${text.already}`);
    if (rounds[1]) show.print(`  ${text.put(list(files))}`);
    if (fixable) { show.print(`  ${text.skill}`); show.print("    npx skills add ValorBrain/shared-team-memory"); }
    if (!memory) show.print(`  ${text.beyond}`);
    show.print();
    const usd = rounds.some(r => r.usd === null) ? 0 : rounds.reduce((sum, r) => sum + r.usd, 0);
    show.print(`  ${show.dim(text.spent(rounds.length * 2, clock(rounds.reduce((sum, r) => sum + r.seconds, 0) * 1000), usd && new Intl.NumberFormat(LOCALE[lang], { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(usd)))}`);
    if (keep) show.print(`  ${show.dim(list(game.folders))}`);
    return { players: players.map(p => p.model ? `${p.agent}:${p.model}` : p.agent), say: game.say, then: game.then, ...(rounds[1] ? { line: line.text } : {}), rounds };
  } finally {
    clean();
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.off(signal, leave);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const text = { type: "string" }, flag = { type: "boolean" };
    const { values, positionals } = parseArgs({ allowPositionals: true, options: { say: text, then: text, to: text, memory: text, dir: text, lang: text, yes: { ...flag, short: "y" }, json: flag, keep: flag, help: { ...flag, short: "h" } } });
    if (values.help) process.stdout.write(HELP);
    else {
      const result = await play({ ...values, players: positionals });
      if (values.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }
  } catch (error) {
    const known = error instanceof Stop || error.code?.startsWith("ERR_PARSE_ARGS");
    process.stderr.write(known ? `\n${error.message}\n` : `${error.stack}\n`);
    process.exitCode = error.exit ?? (known ? 2 : 1);
  }
}
