/**
 * `import <folder|file>` — a folder of markdown (a company brain, docs, ADRs, a decision log) becomes memory.
 *
 * One document for each file, and one for each entry of a decision log, so that a decision is found by itself, with its own
 * date. (collection, path) is the document: running it again revises what changed and leaves the rest alone. Everything
 * lives under `import/`, and only paths under `import/` are ever forgotten, and only with --prune.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, posix, relative, resolve, sep } from "node:path";
import { api } from "./api.js";
import { restContext } from "./cmd-memory.js";
import { usage, CliError, EXIT } from "./errors.js";
import { printJson } from "./output.js";

const PREFIX = "import/";
const TEXT = /\.(md|mdx|markdown|txt)$/i;
const NOT_KNOWLEDGE = /(^|\/)(\.[^/]+|node_modules|vendor|dist|build|coverage)(\/|$)/;
const LOG = /(^|\/)(decisions?|decisions?[-_ ](log|register)|decisions?\/(log|register))\.(md|mdx|markdown)$/i;
const DECISION = /(^|\/)(decisions?|adrs?|decision[-_ ]records?)(\/|\.md)|(^|\/)adr[-_ ]?\d+/i;
const DATE = /\b(20\d\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))\b/;
const ENTRY_ID = /^\W*(?:[A-Z]{1,5}-?\d{1,5}\b|#?\d{1,5}\s*[.:)—–-])/;
const REPLACED = /^\W*(?:status\W+)?(?:superseded|deprecated|rejected|replaced|withdrawn|obsolete)\b/i;
const MAX_BYTES = 512 * 1024;
const LONG_LOG = 6000;
const PARALLEL = 4;

const slug = (text, max = 80) =>
  text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "");

const plain = (text) => text.replace(/[*_`~#]|^\s*[-*+]\s+|\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\s+/g, " ").trim();

/** The files of a folder: what git tracks or would track, or every file when it is not a repository. */
function listFiles(root) {
  let files;
  try {
    files = execFileSync("git", ["-C", root, "ls-files", "-co", "--exclude-standard", "-z"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean);
  } catch {
    files = readdirSync(root, { recursive: true }).map((f) => String(f).split(sep).join("/"));
  }
  return files.filter((f) => TEXT.test(f) && !NOT_KNOWLEDGE.test(f)).sort();
}

/** `title:`, `status:` and `date:` of the frontmatter, and the text without it. */
function readFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  const field = (name) => match && new RegExp(`^${name}\\s*:\\s*["']?(.*?)["']?\\s*$`, "im").exec(match[1])?.[1];
  return { title: field("title") || "", status: field("status") || "", date: DATE.exec(field("date") || field("decided") || field("approval_date") || "")?.[1], body: match ? text.slice(match[0].length) : text };
}

/** Lines outside code blocks, with their index, so that a `#` in a shell example is not a heading. */
function* proseLines(lines) {
  let fence = null;
  for (const [index, line] of lines.entries()) {
    const mark = /^\s*(```+|~~~+)/.exec(line)?.[1][0];
    if (mark) fence = fence === null ? mark : fence === mark ? null : fence;
    else if (fence === null) yield [index, line];
  }
}

/**
 * The entries of a decision log, whichever way it is written: headings with a date or a number, dated bullets, the rows of a
 * table. The first reading that covers half of the text wins. A long log that fits none is cut at its headings. Null keeps
 * the file whole.
 */
export function splitLog(text) {
  const lines = text.split(/\r?\n/);
  const prose = [...proseLines(lines)];
  const headings = prose.flatMap(([at, line]) => {
    const m = /^(#{2,5})\s+(.+)$/.exec(line);
    return m ? [{ at, level: m[1].length, title: m[2] }] : [];
  });
  const cut = (starts, ends) => withRest(starts.map((start, i) => {
    const end = Math.min(starts[i + 1] ?? lines.length, ends.find((e) => e > start) ?? lines.length);
    return { start, end, text: lines.slice(start, end).join("\n").trim() };
  }), lines);
  const byHeading = (min, isEntry) => {
    for (const level of [2, 3, 4, 5]) {
      const starts = headings.filter((h) => h.level === level && isEntry(h));
      if (starts.length >= min) return cut(starts.map((h) => h.at), headings.filter((h) => h.level <= level).map((h) => h.at));
    }
  };
  const byBullet = () => {
    const bullets = prose.filter(([, line]) => /^[-*+]\s/.test(line));
    const dated = bullets.filter(([, line]) => DATE.test(line.slice(0, 40)));
    if (dated.length > 1) return cut(dated.map(([at]) => at), [...bullets.map(([at]) => at), ...headings.map((h) => h.at)].sort((x, y) => x - y));
  };

  for (const read of [() => byHeading(2, (h) => DATE.test(h.title) || ENTRY_ID.test(h.title)), byBullet, () => byRow(prose, lines)]) {
    const log = read();
    if (log && log.rest.length < text.length / 2) return log;
  }
  return (text.length > LONG_LOG && byHeading(3, () => true)) || null;
}

/** One entry for each row of the tables that have a column for the decision. */
function byRow(prose, lines) {
  const isRow = (line) => /^\s*\|.*\|\s*$/.test(line ?? "");
  const cells = (line) => line.trim().slice(1, -1).split(/(?<!\\)\|/).map((c) => c.trim());
  const what = /decision|decided|what/i;
  const entries = [];
  for (const [at, line] of prose) {
    if (!isRow(line) || !what.test(line) || !/^\s*\|[\s:|-]+\|\s*$/.test(lines[at + 1] ?? "")) continue;
    const names = cells(line);
    for (let i = at + 2; isRow(lines[i]); i++) {
      const row = cells(lines[i]);
      entries.push({
        start: i,
        end: i + 1,
        text: names.map((name, k) => (row[k] ? `${name || "·"}: ${row[k]}` : "")).filter(Boolean).join("\n"),
        title: row[names.findIndex((name) => what.test(name))] || row[0],
        id: ENTRY_ID.test(row[0]) ? row[0] : "",
      });
    }
  }
  return entries.length > 1 ? withRest(entries, lines) : null;
}

/** What is left of the file once the entries are out: its title, its rules, the sections that are not entries. */
function withRest(entries, lines) {
  const taken = new Set(entries.flatMap((e) => Array.from({ length: e.end - e.start }, (_, k) => e.start + k)));
  return { entries, rest: lines.filter((_, i) => !taken.has(i)).join("\n").trim() };
}

/** The documents of one file, ready for POST /documents. */
export function documentsOf(path, raw, collection) {
  const { title, status, date, body } = readFrontmatter(raw);
  const doc = (docPath, docTitle, content, { decision, replaced, when }) => ({
    collection,
    path: PREFIX + docPath,
    title: `${replaced ? "[replaced] " : ""}${plain(docTitle).slice(0, 160)}`,
    content,
    content_type: decision && !replaced ? "decision" : "note",
    ...(when ? { event_at: when } : {}),
    metadata: { imported_from: path },
  });

  const log = LOG.test(path) ? splitLog(body) : null;
  if (log) {
    const seen = new Map();
    const entries = log.entries.map((entry) => {
      const first = entry.title ?? entry.text.split("\n")[0];
      const key = slug([entry.id, plain(first)].filter(Boolean).join(" ")) || "entry";
      const times = seen.set(key, (seen.get(key) ?? 0) + 1).get(key);
      const replaced = /^\W*~~/.test(first) || entry.text.split("\n").slice(0, 6).some((l) => REPLACED.test(l));
      return doc(`${path}/${key}${times > 1 ? `-${times}` : ""}`, first, entry.text, { decision: true, replaced, when: DATE.exec(entry.text.split("\n").slice(0, 4).join("\n"))?.[1] });
    });
    return plain(log.rest).length > 80 ? [doc(path, title || basename(path), log.rest, {}), ...entries] : entries;
  }

  const decision = DECISION.test(path) && !/(^|\/)(readme|index|template|\d*-?template)\.\w+$/i.test(path);
  const heading = [...proseLines(body.split(/\r?\n/))].map(([, l]) => /^#\s+(.+)$/.exec(l)?.[1]).find(Boolean);
  const replaced = decision && (REPLACED.test(status) || body.split(/\r?\n/).slice(0, 15).some((l) => /^\W*status\b/i.test(l) && REPLACED.test(l)));
  return [doc(path, title || heading || basename(path), raw, { decision, replaced, when: decision ? date ?? DATE.exec(path)?.[1] ?? DATE.exec(body.split(/\r?\n/).slice(0, 15).join("\n"))?.[1] : undefined })];
}

function collect(target, excluded) {
  const root = resolve(target);
  let stat;
  try {
    stat = statSync(root);
  } catch {
    throw usage(`cannot read ${target}`, "file_not_found", { file: target });
  }
  const base = stat.isDirectory() ? root : dirname(root);
  const files = stat.isDirectory() ? listFiles(root) : [basename(root)];
  const out = excluded.map((e) => posix.normalize(relative(base, resolve(base, e)).split(sep).join("/")).replace(/\/$/, ""));
  return { base, files: files.filter((f) => !out.some((e) => f === e || f.startsWith(`${e}/`))) };
}

export async function cmdImport({ globals, flags, positionals }, { json }) {
  if (!positionals[0]) throw usage("usage: valorbrain import <folder|file>", "missing_argument");
  const { base, files } = collect(positionals[0], flags["--exclude"] ?? []);
  const collection = slug(flags["--collection"] ?? basename(base)) || "brain";

  const skipped = [];
  const docs = files.flatMap((file) => {
    const bytes = readFileSync(join(base, file));
    const text = bytes.toString("utf8");
    const reason = bytes.length > MAX_BYTES ? "larger than 512 KB" : text.includes("\0") || text.includes("\ufffd") ? "not UTF-8 text" : text.trim().length < 8 ? "empty" : "";
    if (reason) skipped.push({ file, reason });
    return reason ? [] : documentsOf(file, text, collection).filter((d) => d.content.trim().length >= 8 && d.path.length <= 500);
  });
  if (!docs.length) throw usage(`no markdown or text files to import in ${positionals[0]}`, "nothing_to_import", { skipped });
  const decisions = docs.filter((d) => d.content_type === "decision").length;
  const what = `${files.length - skipped.length} files → ${docs.length} memories (${decisions} decisions) in "${collection}"`;

  if (flags["--dry-run"]) {
    if (json) return printJson({ ok: true, dry_run: true, collection, files: files.length - skipped.length, memories: docs.length, decisions, skipped, documents: docs.map(({ content, ...d }) => ({ ...d, chars: content.length })) });
    console.log(`[dry-run] ${what}. Nothing was sent.`);
    for (const d of docs) console.log(`  ${d.content_type === "decision" ? "decision" : "note    "}  ${d.event_at ?? "          "}  ${d.path.slice(PREFIX.length)}`);
    for (const s of skipped) console.log(`  skipped   ${s.file} (${s.reason})`);
    return;
  }

  const { key, baseUrl } = restContext(globals);
  const count = { created: 0, updated: 0, unchanged: 0 };
  const failed = [];
  const queue = [...docs];
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let d = queue.shift(); d; d = queue.shift()) {
      try {
        const { action } = await api.addDocument(baseUrl, key, d, { idempotent: true });
        count[action === "updated" || action === "unchanged" ? action : "created"]++;
      } catch (e) {
        // A bad key or a server that is down fails for every file: say it once.
        if (e.exit === EXIT.AUTH || e.code === "network_error") throw e;
        failed.push({ path: d.path, error: e.message });
      }
    }
  }));

  const sent = new Set(docs.map((d) => d.path));
  const listed = await api.findDocuments(baseUrl, key, { collection, pattern: `${PREFIX}**` });
  const gone = (listed.documents ?? []).map((d) => ({ id: d.id, path: String(d.path).replace(`${collection}/`, "") })).filter((d) => d.path.startsWith(PREFIX) && !sent.has(d.path));
  // `id:` names this row. A docid names a content, and another document may hold the same one.
  if (flags["--prune"]) for (const d of gone) await api.forget(baseUrl, key, `id:${d.id}`);

  const result = { ok: failed.length === 0, collection, files: files.length - skipped.length, memories: docs.length, decisions, ...count, failed, skipped, [flags["--prune"] ? "forgotten" : "not_in_folder"]: gone.map((d) => d.path) };
  if (json) printJson(result);
  else {
    console.log(`${failed.length ? "✗" : "✓"} ${what}: ${count.created} new, ${count.updated} revised, ${count.unchanged} unchanged${failed.length ? `, ${failed.length} failed` : ""}`);
    for (const f of failed.slice(0, 10)) console.log(`  failed ${f.path}: ${f.error}`);
    for (const s of skipped) console.log(`  skipped ${s.file} (${s.reason})`);
    if (gone.length && flags["--prune"]) console.log(`  forgot ${gone.length} that are no longer in the folder`);
    else if (gone.length) console.log(`  ${gone.length} in memory are no longer in the folder; \`--prune\` forgets them: ${gone.slice(0, 5).map((d) => d.path.slice(PREFIX.length)).join(", ")}${gone.length > 5 ? "…" : ""}`);
  }
  if (failed.length) process.exitCode = EXIT.FAILURE;
}
