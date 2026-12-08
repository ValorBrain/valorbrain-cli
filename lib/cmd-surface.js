/**
 * `schema <name>` and `discover <query>` — on-demand surface introspection for
 * agents and humans (inspired by cloudflare/cf's `cf schema` & `cf cli search`).
 *
 * Combines the local CLI command spec (`describeSurface()`) with the live
 * public engine manifest (`GET /.well-known/valorbrain-surface.json` — no auth
 * required) so an agent can look up the exact compact `Shape:` of a tool, CLI
 * command, tenant_admin governance policy, or error code without stuffing full
 * documentation into its context window.
 */
import { api } from "./api.js";
import { COMMANDS } from "./args.js";
import { loadConfig, resolveBaseUrl } from "./config.js";
import { usage } from "./errors.js";
import { printJson, notice } from "./output.js";

const VALID_KINDS = new Set(["all", "cli", "tool", "feature", "error", "rest"]);

async function loadRemoteSurface(globals) {
  const cfg = loadConfig();
  const baseUrl = resolveBaseUrl({ urlFlag: globals["--url"], cfg });
  try {
    const manifest = await api.surfaceManifest(baseUrl);
    if (manifest && typeof manifest === "object" && manifest.schema_version === 1) {
      return { baseUrl, manifest, remoteError: null };
    }
    return { baseUrl, manifest: null, remoteError: "unexpected surface manifest shape" };
  } catch (err) {
    return { baseUrl, manifest: null, remoteError: err?.message ?? String(err) };
  }
}

function cliCommandSchema(name) {
  if (!Object.hasOwn(COMMANDS, name)) return null;
  const spec = COMMANDS[name];
  const flags = Object.entries(spec.flags ?? {}).map(([flag, def]) => ({
    name: flag,
    required: false,
    type: def.type === "enum" ? (def.values ?? []).map((v) => JSON.stringify(v)).join("|") : def.type,
    description: def.description,
  }));
  const sketchParts = flags.map((f) => `${f.name}?: ${f.type}`);
  return {
    kind: "cli",
    name,
    usage: spec.usage,
    description: spec.description,
    positionals: spec.positionals,
    shape: `{ ${sketchParts.join(", ")} }`,
    flags,
  };
}

export async function cmdSchema({ globals, flags, positionals }, { json }) {
  const target = (positionals[0] ?? "").trim();
  if (!target) {
    throw usage("usage: valorbrain schema <tool|command|feature|error-code> [--kind all|cli|tool|feature|error]", "missing_argument");
  }
  const kind = (flags["--kind"] || "all").toLowerCase();
  if (!VALID_KINDS.has(kind)) {
    throw usage(`invalid --kind "${kind}" (expected: all, cli, tool, feature, error)`, "invalid_value", { flag: "--kind" });
  }

  const localCli = (kind === "all" || kind === "cli") ? cliCommandSchema(target) : null;
  if (kind === "cli") {
    if (!localCli) throw usage(`no CLI command named "${target}"`, "not_found", { target });
    return emitSchema(localCli, json);
  }

  const { baseUrl, manifest, remoteError } = await loadRemoteSurface(globals);
  const matches = [];
  if (localCli) matches.push(localCli);

  if (manifest) {
    const low = target.toLowerCase();
    if (kind === "all" || kind === "tool") {
      const tool = (manifest.mcp_tools ?? []).find((t) => t.name.toLowerCase() === low);
      if (tool) matches.push({ kind: "tool", ...tool });
    }
    if (kind === "all" || kind === "feature") {
      const feat = (manifest.tenant_features ?? []).find((f) => f.key.toLowerCase() === low);
      if (feat) matches.push({ kind: "feature", ...feat });
    }
    if (kind === "all" || kind === "error") {
      const err = (manifest.errors ?? []).find((e) => e.code.toLowerCase() === low);
      if (err) matches.push({ kind: "error", ...err });
    }
  } else if (remoteError && !localCli) {
    notice(`note: could not fetch ${baseUrl}/.well-known/valorbrain-surface.json (${remoteError})`);
  }

  if (matches.length === 0) {
    throw usage(`no surface entry named "${target}" (try \`valorbrain discover ${target}\`)`, "not_found", { target });
  }
  const primary = matches[0];
  return emitSchema(matches.length === 1 ? primary : { ...primary, also_matched: matches.slice(1) }, json);
}

function emitSchema(entry, json) {
  if (json) {
    printJson({ ok: true, ...entry });
    return;
  }
  if (entry.kind === "cli") {
    console.log(`[cli] ${entry.name} — ${entry.description}`);
    console.log(`Usage: valorbrain ${entry.usage}`);
    if (entry.flags?.length) console.log(`Shape: ${entry.shape}`);
    return;
  }
  if (entry.kind === "tool") {
    console.log(`[mcp tool · ${entry.toolset}] ${entry.name}`);
    if (entry.description) console.log(entry.description);
    if (entry.shape) console.log(`Shape: ${entry.shape}`);
    if (entry.rest_twin) console.log(`REST: ${entry.rest_twin}`);
    return;
  }
  if (entry.kind === "feature") {
    console.log(`[tenant feature · ${entry.category}] ${entry.key} (default: ${entry.default_enabled ? "on" : "off"})`);
    console.log(entry.summary?.en || entry.summary?.pt || "");
    if (entry.settings_schema?.length) {
      console.log(`Settings: ${entry.settings_schema.map((s) => `${s.key}:${s.type}`).join(", ")}`);
    }
    return;
  }
  if (entry.kind === "error") {
    console.log(`[error] ${entry.code} (surfaces: ${(entry.surfaces ?? []).join(", ")})`);
    console.log(`Cause: ${entry.cause?.en || ""}`);
    console.log(`Action: ${entry.action?.en || ""}`);
    return;
  }
  printJson(entry);
}

export async function cmdDiscover({ globals, flags, positionals }, { json }) {
  const query = positionals.join(" ").trim().toLowerCase();
  const kind = (flags["--kind"] || "all").toLowerCase();
  if (!VALID_KINDS.has(kind)) {
    throw usage(`invalid --kind "${kind}" (expected: all, cli, tool, feature, error, rest)`, "invalid_value", { flag: "--kind" });
  }
  const limit = flags["--limit"] ?? 15;
  const tokens = query ? query.split(/\s+/).filter(Boolean) : [];
  const scoreText = (haystack) => {
    if (tokens.length === 0) return 1;
    const low = haystack.toLowerCase();
    let score = 0;
    for (const tok of tokens) {
      if (low.includes(tok)) score += 1;
    }
    return score === tokens.length ? score : 0;
  };

  const results = [];
  if (kind === "all" || kind === "cli") {
    for (const [name, spec] of Object.entries(COMMANDS)) {
      const s = scoreText(`${name} ${spec.description} ${spec.usage}`);
      if (s > 0) results.push({ kind: "cli", name, summary: spec.description, usage: `valorbrain ${spec.usage}` });
    }
  }
  if (kind === "cli") {
    const sliced = results.slice(0, limit);
    if (json) {
      printJson({ ok: true, query: query || null, kind, manifest_sha: null, count: sliced.length, total: results.length, results: sliced });
      return;
    }
    for (const item of sliced) console.log(`[cli] ${item.name} — ${item.summary}`);
    return;
  }

  const { baseUrl, manifest, remoteError } = await loadRemoteSurface(globals);
  if (manifest) {
    if (kind === "all" || kind === "tool") {
      for (const t of manifest.mcp_tools ?? []) {
        const s = scoreText(`${t.name} ${t.toolset} ${t.description} ${t.shape ?? ""}`);
        if (s > 0) results.push({ kind: "tool", name: t.name, toolset: t.toolset, summary: t.description.slice(0, 140), shape: t.shape });
      }
    }
    if (kind === "all" || kind === "feature") {
      for (const f of manifest.tenant_features ?? []) {
        const s = scoreText(`${f.key} ${f.category} ${f.label?.en ?? ""} ${f.label?.pt ?? ""} ${f.summary?.en ?? ""} ${f.summary?.pt ?? ""}`);
        if (s > 0) results.push({ kind: "feature", name: f.key, category: f.category, default_enabled: f.default_enabled, summary: f.summary?.en ?? "" });
      }
    }
    if (kind === "all" || kind === "error") {
      for (const e of manifest.errors ?? []) {
        const s = scoreText(`${e.code} ${e.cause?.en ?? ""} ${e.cause?.pt ?? ""} ${e.action?.en ?? ""}`);
        if (s > 0) results.push({ kind: "error", name: e.code, summary: e.cause?.en ?? "" });
      }
    }
    if (kind === "all" || kind === "rest") {
      for (const p of manifest.public_rest_paths ?? []) {
        const s = scoreText(p);
        if (s > 0) results.push({ kind: "rest", name: p, summary: "public REST endpoint" });
      }
    }
  } else if (remoteError) {
    notice(`note: offline discovery (could not reach ${baseUrl}/.well-known/valorbrain-surface.json: ${remoteError})`);
  }

  const sliced = results.slice(0, limit);
  if (json) {
    printJson({
      ok: true,
      query: query || null,
      kind,
      manifest_sha: manifest?.sha ?? null,
      count: sliced.length,
      total: results.length,
      results: sliced,
    });
    return;
  }
  if (sliced.length === 0) {
    console.log("no matching commands, tools, features, or errors");
    return;
  }
  for (const item of sliced) {
    console.log(`[${item.kind}] ${item.name} — ${item.summary}`);
    if (item.shape) console.log(`  Shape: ${item.shape}`);
  }
  if (results.length > sliced.length) {
    notice(`showing ${sliced.length} of ${results.length} matches (pass --limit ${results.length} for all)`);
  }
}
