/**
 * hook.mjs — the ValorBrain hook client, protocol v2 (ADR-058). Built-ins only.
 *
 * Every harness with file-configured hooks runs this for three moments:
 *
 *   session-start → context for the session (POST /api/v1/hooks/cue, no LLM)
 *   prompt        → context for this prompt (same endpoint, no LLM)
 *   stop          → every few turns, a short memory checkpoint handed to the
 *                   harness's OWN model through the harness's continuation
 *                   mechanism; the model records through MCP (or records nothing)
 *
 * With `send_transcript` on, the Stop hook also hands the session transcript
 * to the engine's extraction (opt-in, decision 18; see "transcript upload").
 *
 * Rules this file keeps:
 *   - The token never travels on argv. It comes from `~/.valorbrain/connect.json`
 *     (0600, written by the installer, one entry PER HARNESS — two harnesses on
 *     one machine may belong to two tenants), `VALORBRAIN_TOKEN`, or — for
 *     installs that predate v2 — a legacy `--token=` argument, which self-heal
 *     then migrates into this harness's entry.
 *   - The dialect comes from the payload, not from the file that invoked us:
 *     Grok loads ~/.cursor/hooks.json unchanged and Cursor loads Claude's
 *     settings.json, so the same command is called by different harnesses.
 *   - Stop never loops. The harness's own re-entry flag wins
 *     (`stop_hook_active` / `stopHookActive`); where there is none (Kiro,
 *     Cursor's per-conversation `loop_count`), an `awaiting` flag marks the
 *     Stop that follows our own continuation.
 *   - Silence is the failure mode: every error path exits 0 with the dialect's
 *     empty answer and at most one line on stderr. A hook that breaks a prompt
 *     is worse than a hook that adds nothing.
 *
 * Two ways to run it, same code:
 *   - `npx -y @valorbrain/connect@<pin> hook <name>` → index.mjs, which lends
 *     its (awaited, ≤2.5s) self-heal;
 *   - `node ~/.valorbrain/bin/connect/launcher.mjs hook <name>` (connect ≥
 *     0.11): the launcher runs `<current version>/hook.mjs` directly. Its
 *     self-heal never runs in the hook: when due (6h throttle, or a cue
 *     naming another pin) it spawns the sibling `index.mjs heal` detached.
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
    appendFileSync, chmodSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync,
    readSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** This package's version. Also its directory name under ~/.valorbrain/bin/connect/. */
export const CLIENT_VERSION = '0.17.3';

export const HOOK_PROTOCOL = 2;
export const DEFAULT_API = 'https://valorbrain-api.valor.digital';

/** Mirrors DEFAULT_CHECKPOINT_POLICY in the engine; the server's answer wins. */
export const DEFAULT_POLICY = Object.freeze({
    min_turns: 3,
    long_turn_ms: 8 * 60_000,
    min_interval_ms: 10 * 60_000,
    max_per_session: 6,
});

const MIN = 60_000;
const STATE_TTL_MS = 12 * 60 * MIN;      // a session idle this long starts over
const AWAITING_TTL_MS = 30 * MIN;        // our continuation must arrive by then
const MAX_TURN_MS = 2 * 60 * MIN;        // one turn never counts for more than this
const LOCK_STALE_MS = 20_000;
const CUE_UNSUPPORTED_TTL_MS = 6 * 60 * MIN;
const STATE_GC_MS = 7 * 24 * 60 * MIN;

// ─── request budget ──────────────────────────────────────────────────────────
// Harnesses cut a hook at 10s (src/harness/adapters.ts in the engine) and a
// cold `npx -y` costs ~3.4s (Qa, VAL-195): the old 7s context budget summed to
// 10.4s, the process got killed mid-request, and the prompt's saved state died
// with it. Both moments now share the 4s stop ceiling — ~2.5s of margin — and
// VALORBRAIN_HOOK_TIMEOUT_MS still overrides for slow private networks.
const CONTEXT_TIMEOUT_MS = 4000;
const STOP_TIMEOUT_MS = 4000;

/** Network budget for one hook moment (postCue and its legacy fallback). */
export function requestTimeoutMs(event, env = {}) {
    return Number(env.VALORBRAIN_HOOK_TIMEOUT_MS) || (event === 'stop' ? STOP_TIMEOUT_MS : CONTEXT_TIMEOUT_MS);
}

// ─── credentials ─────────────────────────────────────────────────────────────

export function credsPath(home) {
    return join(home, '.valorbrain', 'connect.json');
}

function readJson(path) {
    try {
        const v = JSON.parse(readFileSync(path, 'utf-8'));
        return v && typeof v === 'object' ? v : null;
    } catch {
        return null;
    }
}

const str = (v) => (typeof v === 'string' ? v.trim() : '');

/** Engine adapter aliases (src/harness/adapters.ts) → canonical id. Credentials are keyed by the canonical id. */
const HARNESS_ALIASES = {
    claude: 'claude-code', 'kiro-cli': 'kiro', gemini: 'gemini-cli', 'oh-my-pi': 'omp', ohmypi: 'omp',
    'hermes-agent': 'hermes', 'devin-cli': 'devin', agy: 'antigravity', 'antigravity-cli': 'antigravity',
};
export function canonicalHarness(name) {
    const n = str(name).toLowerCase();
    return HARNESS_ALIASES[n] ?? n;
}
// The MCP address (`/mcp?profile=team` too) names the same engine as the REST base.
const normalizeApi = (url) => str(url).replace(/[?#].*$/, '').replace(/\/+$/, '').replace(/\/mcp$/, '');

function readCredsFile(home) {
    // A pre-0.5.0 file ({version:1, api_url, token}, single credential) was only
    // ever written by unpublished builds of this PR and reads as empty on
    // purpose: v1 keyed no harness, and borrowing one harness's token pulled
    // recall from the wrong tenant. Run the installer again to be re-keyed.
    const c = readJson(credsPath(home));
    return c && c.version === 2 && c.harnesses && typeof c.harnesses === 'object' ? c : { version: 2, harnesses: {} };
}

/** This harness's credential, or null. Never another harness's. */
export function readCreds(home, harness) {
    if (!harness) return null;
    const e = readCredsFile(home).harnesses[canonicalHarness(harness)];
    const token = str(e?.token);
    if (!token) return null;
    const creds = { token, api: normalizeApi(e?.api_url) || null };
    if (e?.kiro_engine === 'legacy') creds.kiro_engine = 'legacy';
    if (e?.mode === 'mcp-only') creds.mode = 'mcp-only';
    return creds;
}

/**
 * The API base a token was saved with, from any harness's entry. A base
 * belongs to its token, not to a harness: installing a second harness with the
 * same token reuses the engine the first one was pointed at.
 */
export function savedApiForToken(home, token) {
    if (!token) return null;
    for (const e of Object.values(readCredsFile(home).harnesses)) {
        if (str(e?.token) === token && normalizeApi(e?.api_url)) return normalizeApi(e.api_url);
    }
    return null;
}

/** Every stored entry (for --status). */
export function listCreds(home) {
    const out = {};
    for (const [h, e] of Object.entries(readCredsFile(home).harnesses)) {
        if (str(e?.token)) out[h] = { api: normalizeApi(e?.api_url) || null };
    }
    return out;
}

/**
 * Serialize read-modify-write of connect.json across processes (two harnesses
 * migrating at the same moment must not drop each other's entry). Sync, short,
 * with a stale-lock breaker — a crashed writer never wedges the file.
 */
function withCredsLock(home, fn) {
    const lock = `${credsPath(home)}.lock`;
    mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
    const nap = new Int32Array(new SharedArrayBuffer(4));
    let held = false;
    for (let i = 0; i < 40 && !held; i++) {
        try {
            closeSync(openSync(lock, 'wx'));
            held = true;
        } catch {
            try { if (Date.now() - statSync(lock).mtimeMs > 5_000) unlinkSync(lock); } catch { /* gone */ }
            Atomics.wait(nap, 0, 0, 25);
        }
    }
    try {
        return fn();
    } finally {
        if (held) { try { unlinkSync(lock); } catch { /* already gone */ } }
    }
}

function writeCredsFile(home, data) {
    const path = credsPath(home);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, path);
    try { chmodSync(path, 0o600); } catch { /* not supported on this fs */ }
    return path;
}

/**
 * Atomic read-modify-write of this harness's entry; 0600 file in a 0700 dir.
 * `mcpOnly` records an install without hooks (`--mcp-only`); any other
 * install clears it, so a later plain run upgrades to hooks.
 * `consentedScope`: the manifest `data_scope` a person installed under (only
 * an install run by hand passes it); otherwise the entry keeps its own, or 1.
 */
export function writeCreds(home, { api, token, harness, kiroEngine, mcpOnly = false, consentedScope }) {
    if (!harness) throw new Error('writeCreds needs the harness id');
    const id = canonicalHarness(harness);
    return withCredsLock(home, () => {
        const data = readCredsFile(home); // re-read under the lock
        const prev = data.harnesses[id] || {};
        const entry = { api_url: normalizeApi(api) || DEFAULT_API, token, updated_at: new Date().toISOString() };
        // The engine opt-in is the ONLY record that "agent config in $HOME"
        // means legacy: connect 0.5.1 wrote that file BY DEFAULT, so its
        // existence proves nothing (VAL-224 S1). The default (v3) clears it.
        if (kiroEngine === 'legacy') entry.kiro_engine = 'legacy';
        if (mcpOnly) entry.mode = 'mcp-only';
        // A re-install or a token migration never undoes the person's choice
        // about what leaves the machine (setPrivacy).
        for (const k of PRIVACY_KEYS) {
            if (typeof prev[k] === 'boolean') entry[k] = prev[k];
        }
        entry.install_id = INSTALL_ID.test(String(prev.install_id ?? '')) ? prev.install_id : adoptedInstallId(home, id) || newInstallId();
        entry.consented_scope = Number.isInteger(consentedScope) ? consentedScope : Number.isInteger(prev.consented_scope) ? prev.consented_scope : 1;
        data.harnesses[id] = entry;
        return writeCredsFile(home, data);
    });
}

/** `X-ValorBrain-Install` (contract D): 32 lowercase hex, random, once per machine user and harness. */
export const INSTALL_ID = /^[0-9a-f]{32}$/;

function newInstallId() {
    return randomBytes(16).toString('hex');
}

/** Where the omp bridge and the Hermes plugin keep the install id they generated before connect.json had one. */
const PLUGIN_STATE_FILES = { omp: ['.omp', 'agent', 'valorbrain-bridge-state.json'], hermes: ['.hermes', 'valorbrain-plugin-state.json'] };

/** The id the omp bridge / Hermes plugin already reports, so adopting it does not create a second install row. */
function adoptedInstallId(home, harness) {
    const rel = PLUGIN_STATE_FILES[harness];
    const id = rel ? readJson(join(home, ...rel))?.install_id : null;
    return INSTALL_ID.test(String(id ?? '')) ? id : null;
}

/**
 * Migration to 0.11 (contract C): every entry of connect.json gets an
 * `install_id` and `consented_scope: 1` (the scope every install so far ran
 * under). Idempotent; true when the file changed.
 */
export function ensureInstallIds(home) {
    if (!existsSync(credsPath(home))) return false;
    return withCredsLock(home, () => {
        const data = readCredsFile(home);
        let changed = false;
        for (const [id, entry] of Object.entries(data.harnesses)) {
            if (!entry || typeof entry !== 'object') continue;
            if (!INSTALL_ID.test(String(entry.install_id ?? ''))) { entry.install_id = adoptedInstallId(home, id) || newInstallId(); changed = true; }
            if (!Number.isInteger(entry.consented_scope)) { entry.consented_scope = 1; changed = true; }
        }
        if (changed) writeCredsFile(home, data);
        return changed;
    });
}

/** The data_scope this harness's person consented to (contract C); 1 when nothing is recorded. */
export function consentedScope(home, harness) {
    const v = readCredsFile(home).harnesses[canonicalHarness(harness)]?.consented_scope;
    return Number.isInteger(v) ? v : 1;
}

/**
 * What leaves the machine, per harness (PRD decision 18): `send_prompt`
 * (default true — the prompt of each turn goes to /api/v1/hooks/cue for recall),
 * `send_transcript` (default false — the Hermes plugin, the omp bridge, and
 * the Stop hook of the harnesses in STOP_TRANSCRIPT_HARNESSES) and
 * `checkpoint` (default true — the Stop hook may ask the agent for a
 * memory checkpoint). Kept in this harness's entry of connect.json, so
 * `--prompt off` for Codex leaves Claude Code alone.
 */
export const PRIVACY_KEYS = ['send_prompt', 'send_transcript', 'checkpoint'];

/** Set privacy switches for one harness; creates the entry if the harness has no token yet. */
export function setPrivacy(home, harness, patch) {
    const id = canonicalHarness(harness);
    return withCredsLock(home, () => {
        const data = readCredsFile(home);
        const entry = { ...(data.harnesses[id] || {}) };
        for (const k of PRIVACY_KEYS) {
            if (typeof patch[k] === 'boolean') entry[k] = patch[k];
        }
        data.harnesses[id] = entry;
        return writeCredsFile(home, data);
    });
}

/**
 * Whether this harness may send the prompt. VALORBRAIN_SEND_PROMPT=off|on wins
 * (machine-wide; Gemini CLI drops it from hooks on GitHub runners, where the
 * file is the switch), then
 * the harness's `send_prompt`, then on.
 */
export function promptSharing(home, harness, env = {}) {
    const v = str(env.VALORBRAIN_SEND_PROMPT).toLowerCase();
    if (/^(off|0|false|no)$/.test(v)) return false;
    if (/^(on|1|true|yes)$/.test(v)) return true;
    return readCredsFile(home).harnesses[canonicalHarness(harness)]?.send_prompt !== false;
}

/**
 * Whether the Stop hook may checkpoint for this harness. Same precedence as
 * promptSharing: VALORBRAIN_CHECKPOINT=off|on (machine-wide), then the
 * harness's `checkpoint` in connect.json (`--checkpoint off`; the only switch
 * Gemini CLI hooks see on a GitHub runner, where it drops env), then on.
 */
export function checkpointEnabled(home, harness, env = {}) {
    const v = str(env.VALORBRAIN_CHECKPOINT).toLowerCase();
    if (/^(off|0|false|no)$/.test(v)) return false;
    if (/^(on|1|true|yes)$/.test(v)) return true;
    return readCredsFile(home).harnesses[canonicalHarness(harness)]?.checkpoint !== false;
}

/**
 * The transcript switch as chosen (decision 18): VALORBRAIN_SEND_TRANSCRIPT=
 * off|on (machine-wide), then the harness's `send_transcript` in connect.json
 * (`--transcript on|off`). null when nobody chose.
 */
export function transcriptChoice(home, harness, env = {}) {
    const v = str(env.VALORBRAIN_SEND_TRANSCRIPT).toLowerCase();
    if (/^(off|0|false|no)$/.test(v)) return false;
    if (/^(on|1|true|yes)$/.test(v)) return true;
    const saved = readCredsFile(home).harnesses[canonicalHarness(harness)]?.send_transcript;
    return typeof saved === 'boolean' ? saved : null;
}

/** Whether the Stop hook may upload this harness's session transcript: only an explicit on. */
export function transcriptSharing(home, harness, env = {}) {
    return transcriptChoice(home, harness, env) === true;
}

/** Drop one harness's entry (or all); the file goes when nothing is left. */
export function removeCreds(home, harness) {
    try {
        if (!harness) {
            unlinkSync(credsPath(home));
            return true;
        }
        const id = canonicalHarness(harness);
        return withCredsLock(home, () => {
            const data = readCredsFile(home);
            if (!data.harnesses[id]) return false;
            delete data.harnesses[id];
            if (Object.keys(data.harnesses).length === 0) unlinkSync(credsPath(home));
            else writeCredsFile(home, data);
            return true;
        });
    } catch {
        return false;
    }
}

/**
 * Precedence: legacy `--token=` (argv) > VALORBRAIN_TOKEN > this harness's
 * connect.json entry > the CLI's ~/.valorbrain/config.json (`api_key`). The
 * API base follows the token: an explicit --api / VALORBRAIN_API_URL wins;
 * then a base saved with THIS token (a base belongs to its token, never to
 * another credential's); then — argv/env tokens only — the machine's own
 * `config.json` engine_url, the local engine CLI's file and the only local
 * evidence of a non-public engine: v1 hooks installed from it carry the token
 * on argv, and dropping this step migrated self-hosted v1 clients to the
 * public API in silence. A connect.json base of a DIFFERENT token never
 * pairs. Public default last.
 */
export function resolveCredentials({ argv = [], env = {}, home, harness = '' }) {
    const arg = (p) => argv.find((a) => a.startsWith(p))?.slice(p.length) || '';
    const cli = home ? readJson(join(home, '.valorbrain', 'config.json')) : null;
    const explicit = normalizeApi(arg('--api=')) || normalizeApi(env.VALORBRAIN_API_URL);
    const local = (token) => savedApiForToken(home, token) || normalizeApi(cli?.engine_url) || DEFAULT_API;
    if (arg('--token=')) return { token: arg('--token='), api: explicit || local(arg('--token=')), source: 'argv' };
    if (str(env.VALORBRAIN_TOKEN)) return { token: str(env.VALORBRAIN_TOKEN), api: explicit || local(str(env.VALORBRAIN_TOKEN)), source: 'env' };
    const saved = home ? readCreds(home, harness) : null;
    if (saved?.token) return { token: saved.token, api: explicit || saved.api || DEFAULT_API, source: 'connect' };
    if (str(cli?.api_key)) return { token: str(cli.api_key), api: explicit || normalizeApi(cli?.engine_url) || DEFAULT_API, source: 'config' };
    return { token: null, api: explicit || DEFAULT_API, source: null };
}

// ─── events and dialects ─────────────────────────────────────────────────────

const EVENT_ALIASES = {
    'session-start': 'session_start',
    'session-bootstrap': 'session_start',
    'postcompact-inject': 'session_start',
    prompt: 'prompt',
    'context-surfacing': 'prompt',
    'memory-prepare': 'prompt',
    stop: 'stop',
    // FB-0427: Claude Code and Codex SubagentStart (the worker starts with a clean context).
    'subagent-start': 'subagent_start',
};

/** Legacy extraction hooks: served only when wired explicitly (they upload a transcript). */
export const EXTRACTION_HOOKS = new Set([
    'decision-extractor', 'episode-extractor', 'handoff-generator',
    'feedback-loop', 'precompact-extract', 'staleness-check',
]);

/** Extraction hooks that read nothing but the transcript: with it off the engine returns empty. */
const TRANSCRIPT_ONLY_HOOKS = new Set(['decision-extractor', 'episode-extractor', 'handoff-generator', 'feedback-loop', 'precompact-extract']);

export function normalizeEvent(name) {
    return EVENT_ALIASES[String(name || '').toLowerCase()] || null;
}

const DIALECT_BY_HARNESS = {
    'claude-code': 'claude', claude: 'claude',
    codex: 'codex',
    kiro: 'kiro', 'kiro-cli': 'kiro',
    'gemini-cli': 'gemini', gemini: 'gemini',
    cursor: 'cursor',
    grok: 'grok',
    devin: 'claude', 'devin-cli': 'claude',
    antigravity: 'antigravity', agy: 'antigravity', 'antigravity-cli': 'antigravity',
    opencode: 'text', omp: 'text', hermes: 'text',
};

const GEMINI_EVENTS = /^(BeforeAgent|AfterAgent|BeforeModel|AfterModel|BeforeTool|AfterTool|BeforeToolSelection|PreCompress|SessionEnd|Notification)$/;
const ANTIGRAVITY_EVENTS = /^(PreInvocation|PostInvocation)$/;

/**
 * Which harness is calling. Structured signals only (fields, env), checked in
 * the order that disambiguates shared files: Cursor, Antigravity and Grok first
 * (Antigravity and Grok both send camelCase `hookEventName`, told apart by
 * Antigravity's protojson fields), then Gemini and Kiro by their event
 * vocabulary, then the `--harness` the installer wrote.
 */
export function detectDialect(payload, env = {}, harness = '', format = '') {
    const p = payload && typeof payload === 'object' ? payload : {};
    const ev = typeof p.hook_event_name === 'string' ? p.hook_event_name : '';
    const evCamel = typeof p.hookEventName === 'string' ? p.hookEventName : '';
    if (env.CURSOR_VERSION || typeof p.cursor_version === 'string' || (p.conversation_id && p.generation_id)) return 'cursor';
    if (
        ANTIGRAVITY_EVENTS.test(evCamel)
        || 'conversationId' in p
        || 'rootConversationId' in p
        || 'invocationNum' in p
        || 'continuationActive' in p
        || 'artifactDirectoryPath' in p
        || 'lastUserInput' in p
        || 'terminationReason' in p
    ) return 'antigravity';
    if (typeof p.hookEventName === 'string' || 'stopHookActive' in p || 'workspaceRoot' in p) return 'grok';
    if (env.GEMINI_SESSION_ID || env.GEMINI_PROJECT_DIR || GEMINI_EVENTS.test(ev)) return 'gemini';
    if (ev === 'agentSpawn' || ev === 'userPromptSubmit' || 'assistant_response' in p) return 'kiro';
    const byHarness = DIALECT_BY_HARNESS[String(harness || '').toLowerCase()];
    if (byHarness) return byHarness;
    if (format === 'json') return 'claude';
    if (format === 'text') return 'text';
    return /^[A-Z]/.test(ev) ? 'claude' : 'text';
}

/** How each harness names MCP tools — mirrors the adapters' `toolPrefix`. */
export function toolPrefixFor(dialect) {
    return dialect === 'kiro' ? 'mcp_valorbrain_' : dialect === 'codex' ? 'valorbrain__' : '';
}

const CLAUDE_CONTEXT_EVENTS = new Set(['SessionStart', 'UserPromptSubmit']);

/** stdout for a context event. '' means print nothing. */
export function renderContext(dialect, event, context, payload = {}) {
    const has = typeof context === 'string' && context.trim().length > 0;
    if (event === 'subagent_start') {
        // Only Claude Code and Codex hand a SubagentStart hook's output to the subagent, and neither lets the hook
        // block it. Claude Code: hookSpecificOutput.additionalContext, `hookEventName` = "SubagentStart".
        // Codex: plain text on stdout is added as developer context for the subagent. Nothing to say: no output.
        if (!has) return '';
        // The engine may cut its block in the middle of an emoji, leaving half a surrogate pair: JSON escapes it as
        // \ud83d and the harness parses a string that is not well formed. Node >= 20 has toWellFormed (engines says >= 18).
        const block = context.toWellFormed?.() ?? context;
        if (dialect === 'claude') return JSON.stringify({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: block } });
        if (dialect === 'codex') return block;
        return '';
    }
    switch (dialect) {
        case 'claude':
        case 'codex': {
            if (!has) return '';
            const fromPayload = typeof payload?.hook_event_name === 'string' ? payload.hook_event_name : '';
            const hookEventName = CLAUDE_CONTEXT_EVENTS.has(fromPayload)
                ? fromPayload
                : event === 'prompt' ? 'UserPromptSubmit' : 'SessionStart';
            return JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: context } });
        }
        case 'gemini': {
            // Gemini parses stdout as JSON on exit 0: always print an object.
            if (!has) return '{}';
            const hookEventName = event === 'prompt' ? 'BeforeAgent' : 'SessionStart';
            return JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: context } });
        }
        case 'antigravity': {
            // Antigravity parses stdout as JSON on exit 0: always print an object.
            if (!has) return '{}';
            const block = context.toWellFormed?.() ?? context;
            return JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: block } }] });
        }
        case 'cursor':
            // Only sessionStart can add context in Cursor.
            return has && event === 'session_start' ? JSON.stringify({ additional_context: context }) : '{}';
        case 'grok':
            return ''; // passive stdout is discarded
        default: // kiro, text
            return has ? context : '';
    }
}

/**
 * stdout that makes the harness continue with `cue` as the next instruction.
 *
 * Claude Code continues the turn on `decision:block` too, but renders the
 * reason as "Stop hook error: …" with a "Stop hook error occurred" notice.
 * `hookSpecificOutput.additionalContext` on Stop/SubagentStop continues the
 * same way (same `stop_hook_active` guard and continuation cap) and is shown
 * as "Stop hook feedback: …". Its `hookEventName` must be the event the hook
 * ran for, or Claude Code rejects the output. Needs Claude Code >= 2.1.163
 * (older builds drop it silently); the hook cannot see the version, so there
 * is no decision:block fallback.
 */
export function renderCheckpoint(dialect, cue, payload = {}) {
    switch (dialect) {
        case 'claude': {
            const hookEventName = payload?.hook_event_name === 'SubagentStop' ? 'SubagentStop' : 'Stop';
            return JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: cue } });
        }
        case 'cursor':
            return JSON.stringify({ followup_message: cue });
        case 'gemini':
            return JSON.stringify({ decision: 'deny', reason: cue });
        case 'antigravity':
            return JSON.stringify({ decision: 'continue', reason: cue });
        case 'text':
            return ''; // no continuation mechanism (OpenCode plugin, legacy text)
        default: // codex, kiro, grok
            return JSON.stringify({ decision: 'block', reason: cue });
    }
}

/** stdout for "let the turn end". */
export function renderSilentStop(dialect) {
    return dialect === 'gemini' || dialect === 'cursor' || dialect === 'antigravity' ? '{}' : '';
}

/**
 * The engine's `renderCheckpointCue` v1, used only when the engine predates
 * the cue endpoint. The hooks are the same beside /mcp?profile=team (FB-0605),
 * so a tool that address does not list is named only as "if you have" it.
 */
export function fallbackCue(toolPrefix = '') {
    const t = (name) => `\`${toolPrefix}${name}\``;
    return [
        'ValorBrain memory checkpoint v1 (automatic, at most once every few turns; not an error).',
        "Before you finish, take one short step: review the work since the last checkpoint and record only what a future session (yours or a teammate's) would need.",
        `- a decision (what was chosen, why, what was rejected) → ${t('memory_store')} type="decision"`,
        `- a root cause → type="problem"; a reusable takeaway → type="lesson"`,
        `- progress on long work → ${t('task_state')} action="progress"; work someone else must pick up → ${t('team_handoff')}`,
        `- if you have ${t('memory_used')}: memories you actually relied on → it, with their docids and a one-line note`,
        'One call per durable item. Skip what is already stored, trivial, or secret (credentials belong in the vault, never in memory).',
        'If nothing qualifies, call nothing. Then end your turn with one line, e.g. "checkpoint: 2 saved" or "checkpoint: nothing durable". Do not resume the previous task.',
    ].join('\n');
}

// ─── per-session state ───────────────────────────────────────────────────────

function stateDir(home) {
    return join(home, '.valorbrain', 'state', 'hooks');
}

/**
 * Workspace directory reported by any harness dialect: standard `cwd`,
 * Antigravity `workspacePaths`, Cursor `workspace_roots`, Grok `workspaceRoot`,
 * and harness project env vars. Never sent to the server by default.
 */
export function payloadWorkspace(payload, env = {}) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const agy = Array.isArray(p.workspacePaths) ? str(p.workspacePaths[0]) : '';
    const cur = Array.isArray(p.workspace_roots) ? str(p.workspace_roots[0]) : '';
    return str(p.cwd)
        || str(p.working_dir)
        || str(p.workingDir)
        || str(p.workspaceRoot)
        || agy
        || cur
        || str(env.CURSOR_PROJECT_DIR)
        || str(env.GEMINI_PROJECT_DIR)
        || str(env.CLAUDE_PROJECT_DIR)
        || str(env.DEVIN_PROJECT_DIR);
}

export function sessionKey(dialect, payload, env = {}) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const sid = str(p.session_id) || str(p.sessionId) || str(p.conversation_id) || str(p.conversationId) || str(env.GEMINI_SESSION_ID);
    const where = sid || `cwd:${payloadWorkspace(p, env) || process.cwd()}`;
    return createHash('sha256').update(`${dialect}\n${where}`).digest('hex').slice(0, 24);
}

/** The prompt as the state file keeps it: enough to tell the same one again, not its text, which can carry a password. */
const promptHash = (text) => createHash('sha256').update(str(text)).digest('hex');

function freshState(now) {
    return {
        v: 1, createdAt: now, updatedAt: now,
        turns: 0, busyMs: 0, turnStartedAt: null,
        checkpoints: 0, lastCheckpointAt: null,
        awaiting: false, awaitingAt: null,
        contextAt: null,
        lastStopId: null,
        lastPrompt: null,
    };
}

export function loadState(home, key, now = Date.now()) {
    const s = readJson(join(stateDir(home), `${key}.json`));
    if (!s || s.v !== 1 || typeof s.updatedAt !== 'number' || now - s.updatedAt > STATE_TTL_MS) return freshState(now);
    return { ...freshState(now), ...s };
}

export function saveState(home, key, state, now = Date.now()) {
    try {
        const dir = stateDir(home);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const path = join(dir, `${key}.json`);
        const tmp = `${path}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify({ ...state, updatedAt: now }), { mode: 0o600 });
        renameSync(tmp, path);
    } catch { /* state is an optimisation; never fail the hook for it */ }
}

/** One decider per session at a time — the same Stop can arrive through two files. */
export function acquireLock(home, key, now = Date.now()) {
    const path = join(stateDir(home), `${key}.lock`);
    try {
        mkdirSync(stateDir(home), { recursive: true, mode: 0o700 });
        closeSync(openSync(path, 'wx'));
        return path;
    } catch {
        try {
            if (now - statSync(path).mtimeMs > LOCK_STALE_MS) {
                unlinkSync(path);
                closeSync(openSync(path, 'wx'));
                return path;
            }
        } catch { /* lost the race */ }
        return null;
    }
}

export function releaseLock(path) {
    if (!path) return;
    try { unlinkSync(path); } catch { /* already gone */ }
}

/** Drop state files nobody touched in a week (called at session start). */
export function gcState(home, now = Date.now()) {
    try {
        const dir = stateDir(home);
        for (const f of readdirSync(dir)) {
            const p = join(dir, f);
            try { if (now - statSync(p).mtimeMs > STATE_GC_MS) unlinkSync(p); } catch { /* next */ }
        }
    } catch { /* no dir yet */ }
}

/** This Stop follows a block (ours or anyone's) — never checkpoint it. */
export function isContinuation(payload, state, now = Date.now()) {
    const p = payload || {};
    if (p.stop_hook_active === true || p.stopHookActive === true || p.continuationActive === true) return true;
    return !!(state?.awaiting && typeof state.awaitingAt === 'number' && now - state.awaitingAt < AWAITING_TTL_MS);
}

/** Only a turn that really completed is work worth a checkpoint. */
export function isGenuineCompletion(dialect, payload) {
    const p = payload || {};
    // Cursor's Stop and the OpenCode plugin's: 'completed' | 'aborted' | 'error'.
    if ((dialect === 'cursor' || dialect === 'text') && typeof p.status === 'string') return p.status === 'completed';
    if (dialect === 'grok' && typeof p.reason === 'string' && p.reason) return p.reason === 'end_turn';
    // Antigravity's Stop: only NO_TOOL_CALL is a normal turn completion (not USER_CANCELED, ERROR, MAX_INVOCATIONS, …).
    if (dialect === 'antigravity' && typeof p.terminationReason === 'string' && p.terminationReason) {
        return p.terminationReason === 'NO_TOOL_CALL';
    }
    return true;
}

/**
 * Local mirror of the engine's decideCheckpoint — saves a request when nothing
 * is due. Same floors as the engine: never on the first turn (a one-shot
 * `-p`/SDK/exec run is not a session) and never less than a minute apart.
 */
export function localDecide(state, policy = DEFAULT_POLICY, now = Date.now()) {
    const pol = { ...DEFAULT_POLICY, ...(policy || {}) };
    if (!(pol.max_per_session > 0)) return false;
    if (state.checkpoints >= pol.max_per_session) return false;
    const anchor = state.lastCheckpointAt ?? state.createdAt ?? null;
    if (anchor !== null && now - anchor < Math.max(60_000, pol.min_interval_ms)) return false;
    const minTurns = Math.max(2, pol.min_turns);
    return state.turns >= minTurns || (state.turns >= 2 && state.busyMs >= pol.long_turn_ms);
}

// ─── capability / policy cache (per API) ─────────────────────────────────────

function capsPath(home) {
    return join(home, '.valorbrain', 'state', 'caps.json');
}

function readCaps(home, api) {
    return readJson(capsPath(home))?.[api] || {};
}

function writeCaps(home, api, patch) {
    try {
        const all = readJson(capsPath(home)) || {};
        all[api] = { ...(all[api] || {}), ...patch };
        mkdirSync(dirname(capsPath(home)), { recursive: true, mode: 0o700 });
        writeFileSync(capsPath(home), JSON.stringify(all), { mode: 0o600 });
    } catch { /* cache only */ }
}

// ─── network ─────────────────────────────────────────────────────────────────

const TRANSIENT_GATEWAY_STATUSES = new Set([502, 503, 504, 521, 522, 524]);
// /api/v1/hooks/run runs the LLM extractors server-side for up to minutes. A
// 524 (edge gave up, origin still running) or a reset after the body was sent
// means the first run may still be going: replaying it pays the extraction
// twice and races the session cursor. Same policy as the engine's hosted
// bridge for this endpoint (src/harness/omp-bridge-hosted.ts).
const HOOK_RUN_RETRY_STATUSES = new Set([502, 503, 504, 521, 522]);
const HOOK_RETRY_DELAYS_MS = [200, 500];
const HOOK_RETRY_MIN_REMAINING_MS = 450;

function isTransientNetworkError(err) {
    if (!err || err.name === 'AbortError' || err.name === 'TimeoutError') return false;
    const code = err?.cause?.code || err?.code || '';
    if (
        code === 'ECONNREFUSED' ||
        code === 'ECONNRESET' ||
        code === 'EPIPE' ||
        code === 'ETIMEDOUT' ||
        code === 'UND_ERR_SOCKET' ||
        code === 'UND_ERR_CONNECT_TIMEOUT' ||
        code === 'UND_ERR_HEADERS_TIMEOUT'
    ) {
        return true;
    }
    return err.name === 'TypeError' && /fetch failed|network|socket|closed|terminated/i.test(String(err.message || ''));
}

// Failures that happen before the request reaches the server: nothing ran, so
// a replay cannot duplicate work.
function isPreSendNetworkError(err) {
    if (!err || err.name === 'AbortError' || err.name === 'TimeoutError') return false;
    const code = err?.cause?.code || err?.code || '';
    return code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'UND_ERR_CONNECT_TIMEOUT';
}

const DEFAULT_RETRY_POLICY = { statuses: TRANSIENT_GATEWAY_STATUSES, isRetryableError: isTransientNetworkError };
const HOOK_RUN_RETRY_POLICY = { statuses: HOOK_RUN_RETRY_STATUSES, isRetryableError: isPreSendNetworkError };

function defaultSleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

/**
 * Budget-aware retry for transient gateway blips (502/503/504/52x during an
 * engine restart or edge hiccup) and transport resets. Never retries 4xx, 500,
 * timeouts, or deterministic client errors (e.g. malformed header values), and
 * never exceeds the caller's total timeout budget.
 */
async function fetchWithTransientRetry(url, init, timeoutMs, fetchImpl, sleepImpl = defaultSleep, policy = DEFAULT_RETRY_POLICY) {
    const deadline = Date.now() + timeoutMs;
    for (let attempt = 0; ; attempt++) {
        const remaining = deadline - Date.now();
        const attemptTimeout = Math.max(100, remaining);
        let res;
        try {
            res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(attemptTimeout) });
        } catch (e) {
            const left = deadline - Date.now();
            if (policy.isRetryableError(e) && attempt < HOOK_RETRY_DELAYS_MS.length && left >= HOOK_RETRY_MIN_REMAINING_MS) {
                const wait = Math.min(HOOK_RETRY_DELAYS_MS[attempt], Math.floor(left / 3));
                await sleepImpl(wait);
                continue;
            }
            throw e;
        }
        const left = deadline - Date.now();
        if (policy.statuses.has(res.status) && attempt < HOOK_RETRY_DELAYS_MS.length && left >= HOOK_RETRY_MIN_REMAINING_MS) {
            try { await res.body?.cancel?.(); } catch { /* ignore */ }
            const wait = Math.min(HOOK_RETRY_DELAYS_MS[attempt], Math.floor(left / 3));
            await sleepImpl(wait);
            continue;
        }
        return res;
    }
}

async function postCue(api, token, body, timeoutMs, fetchImpl, headers = {}, sleepImpl = defaultSleep) {
    const res = await fetchWithTransientRetry(`${api}/api/v1/hooks/cue`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
    }, timeoutMs, fetchImpl, sleepImpl);
    let json = null;
    try { json = await res.json(); } catch { /* non-JSON body */ }
    return { status: res.status, json };
}

/**
 * One MCP tool call over Streamable HTTP without an SDK (2026-07-28 wire: no
 * initialize handshake, a single POST with the `_meta` envelope). Fallback for
 * engines that predate the cue endpoint.
 */
export async function callTool(api, token, name, args, timeoutMs, fetchImpl, clientVersion = '0.6.0', headers = {}, sleepImpl = defaultSleep) {
    const res = await fetchWithTransientRetry(`${api}/mcp`, {
        method: 'POST',
        headers: {
            ...headers,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${token}`,
            'MCP-Protocol-Version': '2026-07-28',
            'Mcp-Method': 'tools/call',
            'Mcp-Name': name,
        },
        body: JSON.stringify({
            jsonrpc: '2.0', id: 1, method: 'tools/call',
            params: {
                name, arguments: args,
                _meta: {
                    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                    'io.modelcontextprotocol/clientInfo': { name: 'valorbrain-connect', version: clientVersion },
                    'io.modelcontextprotocol/clientCapabilities': {},
                },
            },
        }),
    }, timeoutMs, fetchImpl, sleepImpl);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    const payload = text.startsWith('{') ? text : (text.split('\n').find((l) => l.startsWith('data:')) || '').slice(5).trim();
    if (!payload) throw new Error('empty response');
    const parsed = JSON.parse(payload);
    if (parsed.error) throw new Error(parsed.error.message || 'tool error');
    return parsed.result;
}

async function legacyContext(api, token, message, timeoutMs, fetchImpl, clientVersion, headers = {}, sleepImpl = defaultSleep) {
    const result = await callTool(api, token, 'memory_prepare', { message, fast_mode: true }, timeoutMs, fetchImpl, clientVersion, headers, sleepImpl);
    return (result?.content || []).map((c) => c?.text).filter(Boolean).join('\n').trim();
}

export const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024;

/**
 * A transcript for /api/v1/hooks/run, at most `max` bytes (the engine's
 * HOOK_TRANSCRIPT_MAX_BYTES). Larger files keep their TAIL, and each dropped
 * head line becomes an empty line: the engine's extraction cursor counts
 * lines, so line N of the file stays line N of the upload and a trimmed
 * upload never re-extracts or skips what the cursor already passed. The cut
 * falls after a newline, so the UTF-8 stays whole.
 */
export function readTranscriptCapped(path, max = MAX_TRANSCRIPT_BYTES) {
    const buf = readFileSync(path);
    if (buf.length <= max) return buf.toString('utf-8');
    let start = buf.indexOf(0x0a, buf.length - max);
    if (start === -1) return '';
    start += 1;
    let dropped = 0;
    for (let i = buf.indexOf(0x0a); i !== -1 && i < start; i = buf.indexOf(0x0a, i + 1)) dropped++;
    while (start < buf.length && dropped + (buf.length - start) > max) {
        const next = buf.indexOf(0x0a, start);
        if (next === -1) return '\n'.repeat(Math.min(dropped, max));
        start = next + 1;
        dropped++;
    }
    return '\n'.repeat(dropped) + buf.subarray(start).toString('utf-8');
}

/**
 * Legacy explicit extraction hooks (uploads the transcript to /api/v1/hooks/run).
 * `withTranscript: false` (an explicit `send_transcript` off) never reads it.
 */
async function runExtraction(api, token, name, payload, fetchImpl, { withTranscript = true, headers = {} } = {}) {
    const input = {
        sessionId: payload?.session_id || payload?.sessionId,
        prompt: payload?.prompt,
        hookEventName: payload?.hook_event_name || payload?.hookEventName,
        workingDir: payload?.cwd || payload?.working_dir || payload?.workingDir,
        lastAssistantMessage: payload?.last_assistant_message || payload?.lastAssistantMessage,
    };
    let transcript = '';
    const tp = withTranscript ? (payload?.transcript_path || payload?.transcriptPath) : '';
    if (tp && existsSync(tp)) {
        try { transcript = readTranscriptCapped(tp); } catch { transcript = ''; }
    }
    const res = await fetchImpl(`${api}/api/v1/hooks/run`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ hook: name, input, transcript }),
        signal: AbortSignal.timeout(20_000),
    });
    return res.ok;
}

// ─── main ────────────────────────────────────────────────────────────────────

// Presentation + opt-in project slug. Profiles are operator-owned and local.
// Local directories and resume hints never leave the machine; only an explicit,
// strictly validated `project` slug (or `VALORBRAIN_PROJECT`) is sent to the engine.
const focusWords = text => str(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().match(/[a-z0-9]+/g) || [];
const alwaysFull = /\b(?:security|seguranca|credentials?|credencia(?:is|l)|secrets?|segredo|revoked|forbidden|never|must|restricao|bloqueio|obrigatorio|consentimento|consent|critical|privacy|privacidade|lgpd|governanca|acesso|permissao|permissoes|safety|risco|alerta|superseded|revogad[ao]|handoff|preferencia|preferences|checkpoint|proibid[ao]|nunca)\b/;
const factLine = /^- ([\w.-]+)@(\d{4}-\d\d-\d\d): (.+)$/;
const trailingWarningLine = /^⚠️?\s+/;
const compactedRefsPrefix = 'Other dated references (keyed_facts_as_of): ';
const PROJECT_SLUG_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/i;

export function validProjectSlug(raw) {
    const v = str(raw);
    return PROJECT_SLUG_RE.test(v) ? v.toLowerCase() : '';
}

export function focusPromptFacts(context, prompt, topics, audit) {
    const unchanged = { context, references: 0 };
    if (!Array.isArray(topics) || !topics.length || !context.includes('<funnel>')) return unchanged;
    const aliases = new Set(topics.flatMap(focusWords).filter(w => w.length >= 4));
    if (!aliases.size) return unchanged;
    const words = new Set(focusWords(prompt).filter(w => w.length >= 4));
    const touches = text => focusWords(text).some(w => aliases.has(w));
    // Do not rewrite free-form prose, changed-fact banners or multiline entries.
    const lines = context.split('\n');
    const start = lines.indexOf('<funnel>');
    const end = lines.indexOf('</funnel>', start + 1);
    const header = lines.indexOf('Keyed facts:', start + 1);
    if (start < 0 || header < start || end <= header || lines.lastIndexOf('<funnel>') !== start) return unchanged;
    const facts = [];
    const trailingNotes = [];
    let existingRefs = [];
    let pos = header + 1;
    let seenTail = false;
    for (; pos < end; pos++) {
        const line = lines[pos];
        if (/^(?:Episodes:|Top docs\b|Full turns for the dates requested\b|## )/.test(line)) break;
        if (line.startsWith(compactedRefsPrefix)) {
            if (seenTail && existingRefs.length) return unchanged;
            seenTail = true;
            existingRefs = line.slice(compactedRefsPrefix.length).split(',').map(s => s.trim()).filter(Boolean);
            continue;
        }
        if (trailingWarningLine.test(line)) {
            seenTail = true;
            trailingNotes.push(line);
            continue;
        }
        if (!seenTail && line.startsWith('- ')) {
            const match = line.match(factLine);
            if (!match) return unchanged;
            const [, key, date] = match;
            facts.push({ key, date, line, local: touches(key) });
            continue;
        }
        return unchanged;
    }
    // A folder alone is not evidence of the current topic. Require a local
    // family in the result. Small, mixed sets still need a second signal.
    const hits = facts.filter(f => f.local).length;
    const eligible = hits && (touches(prompt) || (words.size >= 3 && (facts.length >= 4 || hits >= 2)));
    const warningText = trailingNotes.join('\n');
    const full = [], refs = [];
    for (const fact of facts) {
        const { local, line, key } = fact;
        const tokens = focusWords(key);
        const unique = new Set(tokens.filter(t => words.has(t)));
        const direct = words.has(tokens[0]) || words.has(tokens[1]) || unique.size >= 2 ||
            (words.size <= 4 && unique.size > 0) || prompt.includes(key);
        const warned = warningText.length > 0 && warningText.includes(key);
        if (audit?.protect(fact, direct) || !eligible || local || direct || warned || touches(line) || alwaysFull.test(focusWords(line).join(' '))) full.push(line);
        else refs.push(fact);
    }
    if (!refs.length) return unchanged;
    const mergedRefs = [...new Set([...existingRefs, ...refs.map(f => f.key + '@' + f.date)])];
    const note = compactedRefsPrefix + mergedRefs.join(', ');
    lines.splice(header + 1, pos - (header + 1), ...full, note, ...trailingNotes);
    const compact = lines.join('\n');
    if (compact.length >= context.length) return unchanged;
    audit?.shortened(refs);
    return { context: compact, references: refs.length };
}

/** The context-focus.json entry of the deepest directory that holds `cwd`: what a prompt typed there uses. */
export function focusProfile(home, cwd) {
    if (!home || !isAbsolute(str(cwd))) return null;
    const config = readJson(join(home, '.valorbrain', 'context-focus.json'));
    const profiles = Array.isArray(config?.projects) ? config.projects : [];
    // `connect --project` of 0.16.2 to 0.17.2 wrote the slug here, where nothing read it (#967).
    const older = Object.entries(config?.directories ?? {}).map(([root, d]) => ({ root, project: d?.project }));
    try {
        const dir = realpathSync(cwd);
        let best = null;
        for (const profile of [...profiles, ...older]) {
            const hasTopics = Array.isArray(profile?.topics);
            const project = validProjectSlug(profile?.project);
            if (!isAbsolute(str(profile?.root)) || (!hasTopics && !project)) continue;
            let root;
            try { root = realpathSync(profile.root); } catch { continue; }
            if ((dir === root || dir.startsWith(root + sep)) && root.length > (best?.root.length || 0)) {
                best = { root, topics: hasTopics ? profile.topics : [], project, resume: profile.resume };
            } else if (root === best?.root && !best.project && older.includes(profile)) best.project = project;
        }
        return best;
    } catch { return null; }
}

// Only the immediately preceding set of shortened facts can trigger a
// follow-up signal. Scope opaque fingerprints to this account, project and
// session. They cannot be used to retrieve content from another harness.
function applyFocus(context, prompt, profile, state, key, creds, dialect, harness, sessionId) {
    const stats = {};
    for (const field of ['prompts', 'compacted', 'before', 'after', 'references', 'changed', 'revisited', 'resumeHints']) {
        const n = state.focusStats?.[field];
        stats[field] = Number.isSafeInteger(n) && n >= 0 ? n : 0;
    }
    const scope = JSON.stringify([creds.api, profile.root, key]);
    const tag = value => createHmac('sha256', creds.token).update(scope).update(value).digest('hex').slice(0, 32);
    const previous = sessionId ? state.focusRefs : null;
    const changed = new Set(), revisited = new Set();
    const next = {};
    const words = focusWords(prompt);
    const { resume } = profile;
    const topicMatch = /^[a-z0-9]{4,48}$/.test(str(resume?.topic)) && words.includes(resume.topic);
    // An explicitly named side project takes priority over the directory.
    const aliases = profile.topics.flatMap(focusWords);
    const outside = topicMatch && !aliases.includes(resume.topic);
    const mixed = outside && aliases.some(alias => words.includes(alias));
    const preview = focusPromptFacts(context, prompt, outside ? [] : profile.topics, {
        protect(fact, direct) {
            const id = tag('key:' + fact.key);
            if (!previous?.[id]) return false;
            if (previous[id] !== tag('line:' + fact.line)) changed.add(id);
            else if (direct) revisited.add(id);
            return changed.has(id);
        },
        shortened(facts) {
            if (!sessionId) return;
            for (const fact of facts.slice(0, 32)) next[tag('key:' + fact.key)] = tag('line:' + fact.line);
        },
    });
    if (Object.keys(next).length) state.focusRefs = next;
    else delete state.focusRefs;
    stats.changed += changed.size;
    stats.revisited += revisited.size;
    stats.prompts++;
    if (preview.references) stats.compacted++;
    stats.before += context.length;
    stats.references += preview.references;
    let result = preview.context;
    // An operator may explicitly point selected clients at a shared ledger.
    // Never put the hint into the server request, fetch it here, or treat
    // another agent's record as authorization to act.
    if (sessionId && topicMatch && !mixed && Array.isArray(resume.harnesses) && resume.harnesses.some(h => canonicalHarness(h) === harness) &&
        typeof resume.session === 'string' && /^[a-z0-9][a-z0-9_-]{1,63}$/.test(resume.session) &&
        /^(?:(?:pode|vamos|please) )?(?:continuar?|continue|retom[ae]|retomar|resume|prosseguir|prossiga)\b/.test(words.join(' ')) &&
        !words.some(w => ['nao', 'never', 'stop', 'cancelar'].includes(w)) &&
        state.focusResume !== tag('resume:' + resume.session) && !context.includes(resume.session)) {
        result += '\nLocal resume reference: ' + toolPrefixFor(dialect) + 'task_state action="read" session="' +
            resume.session + '" (ledger_only=true if supported). Verify the task, scope and current state before using it.';
        state.focusResume = tag('resume:' + resume.session);
        stats.resumeHints++;
    }
    stats.after += result.length;
    state.focusStats = stats;
    return result;
}

function readPrompt(p) {
    for (const k of ['prompt', 'user_prompt', 'userPrompt', 'lastUserInput', 'message', 'query', 'text']) {
        if (typeof p?.[k] === 'string' && p[k].trim()) return p[k];
    }
    return '';
}

/**
 * `text` with the credential taken out: the whole token, and each piece of it between control characters (an error
 * that quotes a malformed header value may cut it there). Pieces under 8 characters are left alone: they would also
 * eat ordinary words.
 */
export function redactToken(text, token) {
    let out = String(text);
    if (typeof token !== 'string' || !token) return out;
    const pieces = token.split(/[\u0000-\u001f\u007f]+/).filter((p) => p.length >= 8);
    for (const secret of [token, ...pieces].sort((a, b) => b.length - a.length)) out = out.split(secret).join('<token>');
    return out;
}

/**
 * Run one hook. Returns the exit code (always 0 — silence is the failure mode).
 *
 * `deps` makes it testable and lets the installer plug in its self-heal:
 *   env, home, payload (parsed stdin), fetchImpl, now, heal, out, err, clientVersion,
 *   onPinHint (called with a cue response's `client_pin`)
 */
export async function runHook(argv, deps = {}) {
    const env = deps.env ?? process.env;
    const home = deps.home ?? env.HOME ?? '';
    const now = deps.now ?? Date.now();
    const fetchImpl = deps.fetchImpl ?? ((u, i) => fetch(u, i));
    const sleepImpl = deps.sleep ?? defaultSleep;
    const out = deps.out ?? ((s) => process.stdout.write(s + '\n'));
    const errOut = deps.err ?? ((s) => process.stderr.write(`[valorbrain] ${s}\n`));
    const clientVersion = deps.clientVersion ?? '0.6.0';
    const payload = deps.payload && typeof deps.payload === 'object' ? deps.payload : {};

    const name = argv.find((a) => !a.startsWith('-')) || 'context-surfacing';
    const format = argv.find((a) => a.startsWith('--format='))?.slice(9) || '';
    const harness = canonicalHarness(argv.find((a) => a.startsWith('--harness='))?.slice(10) || str(env.VALORBRAIN_HARNESS));
    const dialect = detectDialect(payload, env, harness, format);
    const emit = (s) => { if (s) out(s); return 0; };
    const event = normalizeEvent(name);

    let ancestry;
    const ancestors = () => (ancestry ??= deps.ancestors ?? ancestorCommands({ spawnSyncImpl: deps.spawnSyncImpl }));
    // A hook file is read by more programs than the one it was installed for (hookHost). When that program
    // has a hook of its own for this moment, this copy is the second one of the same turn: theirs answers,
    // this one stays quiet.
    const hosting = hookHost(harness, env, ancestors);
    const host = hosting === 'devin' ? 'devin' : '';
    if (host && ownHookInstalled(home, host, name)) {
        return emit(event === 'stop' ? renderSilentStop(dialect) : renderContext(dialect, event, '', payload));
    }
    /** Who the engine is told is calling. Credentials, preferences and self-heal stay those of the install. */
    const caller = host || harness;

    const creds = resolveCredentials({ argv, env, home, harness });
    // Every stderr line goes through here: the token travels in a header, and a malformed one (a control character
    // in the middle) makes fetch throw a message that quotes the whole header value (`Headers.append: "Bearer ..."`).
    const err = (s) => errOut(redactToken(s, creds.token));

    if (!creds.token) {
        // Not an error for the harness, but the user should be able to find out.
        if (event || EXTRACTION_HOOKS.has(name)) err(`${name}: no credentials (run: npx -y @valorbrain/connect)`);
        return emit(event === 'stop' ? renderSilentStop(dialect) : renderContext(dialect, event, '', payload));
    }

    const heal = typeof deps.heal === 'function'
        ? Promise.race([
            Promise.resolve().then(() => deps.heal({ api: creds.api, token: creds.token, harness, home, credsSource: creds.source })),
            new Promise((r) => setTimeout(r, 2500)),
        ]).catch(() => {})
        : Promise.resolve();
    // Contract D: every hosted request says which client, harness and install it is;
    // ADR-084: and, when the harness knows, the kind of run (runHeaders). Built on
    // the first request: reading the run kind may cost a `ps`.
    let run;
    const runInfo = () => (run ??= runHeaders(inferRunKind(dialect, env, payload, ancestors), env));
    let hosted;
    const hostedHeaders = () => (hosted ??= { ...clientHeaders(home, caller || dialect, CLIENT_VERSION, env), ...runInfo() });
    /** POST the cue; a `client_pin` naming another version starts a detached heal (deps.onPinHint). */
    const sendCue = async (body) => {
        const r = await postCue(creds.api, creds.token, body, requestTimeoutMs(event, env), fetchImpl, hostedHeaders(), sleepImpl);
        if (r.json?.client_pin && typeof deps.onPinHint === 'function') {
            try { deps.onPinHint(r.json.client_pin); } catch { /* fail-open */ }
        }
        return r;
    };

    if (EXTRACTION_HOOKS.has(name)) {
        // Wiring an extraction hook by hand is itself the opt-in (as in 0.9),
        // so an unset switch uploads. An explicit off wins: no transcript is
        // read or sent, and a hook that only reads the transcript is not
        // called at all (the engine would return empty and spend the rate limit).
        const withTranscript = transcriptChoice(home, harness, env) !== false;
        if (!withTranscript && TRANSCRIPT_ONLY_HOOKS.has(name)) {
            await heal;
            return 0;
        }
        await Promise.all([runExtraction(creds.api, creds.token, name, payload, fetchImpl, { withTranscript, headers: hostedHeaders() }).catch(() => false), heal]);
        return 0;
    }
    if (!event) {
        await heal;
        return 0;
    }

    // ── subagent start (FB-0427) ──
    // A subagent starts with a clean context: what session-start and prompt injected stays in its parent's
    // conversation. The engine answers a short block of fixed size (the parent's open ledger with its origin line,
    // a few recent decisions, how to record) in `context`. Stateless on purpose (no turn bookkeeping, no lock, no
    // dedupe record: a subagent is not a turn of the session) and fail-open: a network failure, a timeout or an
    // engine that does not know the event prints nothing and exits 0 — the subagent starts without it, never waits
    // on us beyond the context budget.
    if (event === 'subagent_start') {
        const injectable = dialect === 'claude' || dialect === 'codex';
        const caps0 = readCaps(home, creds.api);
        const cueMissing = caps0.cue === false && typeof caps0.cueCheckedAt === 'number' && now - caps0.cueCheckedAt < CUE_UNSUPPORTED_TTL_MS;
        let context = '';
        if (injectable && !cueMissing) {
            try {
                const r = await sendCue({
                    harness: caller || dialect,
                    // The PARENT's session (both harnesses send it): the ledger the engine reads is the parent's.
                    session_id: str(payload.session_id) || str(payload.sessionId) || null,
                    event,
                    ...(str(payload.agent_id) ? { agent_id: str(payload.agent_id) } : {}),
                    ...(str(payload.agent_type) ? { agent_type: str(payload.agent_type) } : {}),
                });
                if (r.status >= 200 && r.status < 300) context = typeof r.json?.context === 'string' ? r.json.context : '';
                else err(`${event}: HTTP ${r.status}`);
            } catch (e) {
                err(`${event}: ${e?.name === 'TimeoutError' ? 'timed out' : e?.message || 'request failed'}`);
            }
        }
        await heal;
        return emit(renderContext(dialect, event, context, payload));
    }

    const timeoutMs = requestTimeoutMs(event, env);
    const key = sessionKey(dialect, payload, env);
    const state = loadState(home, key, now);
    const caps = readCaps(home, creds.api);
    const cueKnownMissing = caps.cue === false && typeof caps.cueCheckedAt === 'number' && now - caps.cueCheckedAt < CUE_UNSUPPORTED_TTL_MS;
    const sessionId = str(payload.session_id) || str(payload.sessionId) || str(payload.conversation_id) || str(payload.conversationId) || str(env.GEMINI_SESSION_ID) || null;
    const base = { harness: caller || dialect, session_id: sessionId };

    // ── context moments ──
    if (event === 'session_start' || event === 'prompt') {
        // Antigravity fires PreInvocation before EVERY model call in a turn
        // (invocationNum is 0-based: 0 on turn start, 1..N on tool-loop follow-ups)
        // and again at the start of a Stop-hook continuation with the same
        // lastUserInput. Only invocation 0 of a fresh user turn queries memory
        // and resets turn bookkeeping.
        const antigravityFollowup = dialect === 'antigravity' && event === 'prompt' && (
            (typeof payload.invocationNum === 'number' && payload.invocationNum > 0)
            || (state.awaiting && typeof state.awaitingAt === 'number' && now - state.awaitingAt < AWAITING_TTL_MS
                && str(payload.lastUserInput) && promptHash(payload.lastUserInput) === state.lastPrompt)
        );
        if (antigravityFollowup) {
            await heal;
            return emit(renderContext(dialect, event, '', payload));
        }
        if (event === 'prompt') {
            state.turnStartedAt = now;
            state.awaiting = false; // a new user prompt ends any pending continuation
            if (dialect === 'antigravity') state.lastPrompt = promptHash(readPrompt(payload));
        } else {
            delete state.focusResume;
            delete state.focusRefs;
            gcState(home, now);
        }
        const injectable = dialect !== 'grok' && !(dialect === 'cursor' && event === 'prompt');
        const duplicate = event === 'session_start' && typeof state.contextAt === 'number' && now - state.contextAt < 20_000;
        const prompt = event === 'prompt' ? readPrompt(payload) : '';
        if (!injectable || duplicate || (event === 'prompt' && (!prompt.trim() || !promptSharing(home, harness, env)))) {
            if (event === 'prompt') delete state.focusRefs;
            saveState(home, key, state, now);
            await heal;
            return emit(renderContext(dialect, event, '', payload));
        }
        // The harness may kill us while the request is in flight (its 10s cut
        // minus a cold npx). Persist the turn bookkeeping BEFORE the network:
        // a killed prompt keeps turnStartedAt/awaiting=false on disk, so the
        // Stop that ends the turn still counts it instead of misreading a
        // stale awaiting flag as our continuation.
        saveState(home, key, state, now);
        const focusOff = env.VALORBRAIN_CONTEXT_FOCUS === 'off';
        const profile = event === 'prompt' && !focusOff ? focusProfile(home, payloadWorkspace(payload, env)) : null;
        const project = event === 'prompt' ? (validProjectSlug(env.VALORBRAIN_PROJECT) || (profile?.project ?? '')) : '';
        let context = '';
        let failure = '';
        try {
            let served = false;
            if (!cueKnownMissing) {
                const r = await sendCue({
                    ...base, event,
                    // The engine keeps 8k chars and caps the body at 64 KB: a
                    // pasted log must not become a 413 and lose recall.
                    ...(event === 'prompt' ? { prompt: prompt.slice(0, 8_000) } : {}),
                    ...(project ? { project } : {}),
                    ...(typeof payload.source === 'string' ? { source: payload.source } : {}),
                });
                if (r.status === 404 || r.status === 405) writeCaps(home, creds.api, { cue: false, cueCheckedAt: now });
                else if (r.status === 403) {
                    // An engine that predates the cue treats this POST as a
                    // write and refuses read-scoped tokens: use the legacy path
                    // this once (not cached — on a current engine a 403 is real).
                }
                else if (r.status >= 200 && r.status < 300) {
                    served = true;
                    context = typeof r.json?.context === 'string' ? r.json.context : '';
                    if (r.json?.policy) writeCaps(home, creds.api, { cue: true, policy: r.json.policy, cueCheckedAt: now });
                } else {
                    served = true; // the endpoint exists and refused: do not paper over it
                    failure = `${event}: HTTP ${r.status}`;
                }
            }
            if (!served) {
                context = await legacyContext(creds.api, creds.token, (prompt || 'session start').slice(0, 8_000), timeoutMs, fetchImpl, clientVersion, hostedHeaders(), sleepImpl);
            }
        } catch (e) {
            failure = `${event}: ${e?.name === 'TimeoutError' ? 'timed out' : e?.message || 'request failed'}`;
        }
        if (failure) err(failure);
        if (event === 'session_start' && context) state.contextAt = now;
        if (event === 'prompt') {
            if (context && !failure && profile) {
                context = applyFocus(context, prompt.slice(0, 8_000), profile, state, key, creds, dialect, harness, sessionId);
            } else delete state.focusRefs;
        }
        saveState(home, key, state, now);
        await heal;
        return emit(renderContext(dialect, event, context, payload));
    }

    // ── stop ──
    // Serialized per session: the same Stop can reach us through two files
    // (Cursor runs its own hooks.json and Claude's settings.json; Grok runs its
    // own and Cursor's). Whoever holds the lock owns this Stop; the other one
    // stays silent and does not touch the state — counting it would count the
    // same turn twice.
    const silent = renderSilentStop(dialect);
    // Opt-in transcript upload (decision 18), before and independent of the
    // checkpoint switch. Only decides and spawns: the upload runs detached.
    // Not from a hook another program runs, nor from one whose host could not be told (`unknown`): the opt-in
    // was given for the sessions of the harness it was installed for, and a transcript is not sent on a guess.
    try { if (hosting === '' || hosting === 'other') kickTranscriptUpload({ env, home, now, harness, dialect, payload, sessionId, key, state, deps, ancestors }); } catch { /* fail-open */ }
    // Opt-out: VALORBRAIN_CHECKPOINT, then this harness's `checkpoint` in
    // connect.json (the engine has its own switch for everyone). And headless
    // runs / Antigravity subagents: an SDK-driven Claude Code session's final
    // message or a subagent's return to its parent is never a place for a checkpoint.
    const antigravitySubagent = dialect === 'antigravity'
        && str(payload.rootConversationId) && str(payload.conversationId)
        && str(payload.rootConversationId) !== str(payload.conversationId);
    if (!checkpointEnabled(home, harness, env) || /^sdk/i.test(str(env.CLAUDE_CODE_ENTRYPOINT)) || antigravitySubagent) {
        await heal;
        return emit(silent);
    }
    // Without a session id the state is keyed by directory, and a directory
    // cannot tell one-shot runs (CI, agent daemons reusing a workdir) from a
    // session — so no checkpoint. Every documented dialect sends an id.
    if (!sessionId) {
        await heal;
        return emit(silent);
    }
    const lock = acquireLock(home, key, now);
    if (!lock) {
        await heal;
        return emit(silent);
    }
    let output = silent;
    try {
        const st = loadState(home, key, now); // re-read under the lock
        const stopId = str(payload.generation_id) || str(payload.promptId) || str(payload.turn_id);
        if (stopId && stopId === st.lastStopId) {
            // Same event delivered twice, one after the other.
        } else if (!isGenuineCompletion(dialect, payload)) {
            if (stopId) st.lastStopId = stopId;
            saveState(home, key, st, now);
        } else if (isContinuation(payload, st, now)) {
            st.awaiting = false;
            st.awaitingAt = null;
            if (stopId) st.lastStopId = stopId;
            saveState(home, key, st, now);
        } else {
            if (stopId) st.lastStopId = stopId;
            st.turns += 1;
            if (typeof st.turnStartedAt === 'number') st.busyMs += Math.min(Math.max(0, now - st.turnStartedAt), MAX_TURN_MS);
            st.turnStartedAt = null;
            // A save before the threshold also starts a new work window.
            // Otherwise a short follow-up pays for work already recorded.
            const policy = caps.policy || DEFAULT_POLICY;
            if (dialect === 'codex' && policy.max_per_session !== 0 && codexTurnSaved(payload, home, env)) {
                resetCheckpointWindow(st, now);
            } else if (dialect !== 'text' && localDecide(st, policy, now)) {
                output = (await checkpointFor(st)) || silent;
            }
            saveState(home, key, st, now);
        }
    } finally {
        releaseLock(lock);
    }
    await heal;
    return emit(output);

    /** Ask the server (or, on an older engine, use the built-in cue); mutates `st`. */
    async function checkpointFor(st) {
        let cue = null;
        let reset = false;
        let resetAt = null;
        if (cueKnownMissing) {
            cue = fallbackCue(toolPrefixFor(dialect));
        } else {
            try {
                const r = await sendCue({
                    ...base, event: 'stop',
                    state: {
                        turns: st.turns,
                        busy_ms: st.busyMs,
                        checkpoints: st.checkpoints,
                        session_started_at: st.createdAt,
                        last_checkpoint_at: st.lastCheckpointAt,
                    },
                });
                if (r.status === 404 || r.status === 405) {
                    writeCaps(home, creds.api, { cue: false, cueCheckedAt: now });
                    cue = fallbackCue(toolPrefixFor(dialect));
                } else if (r.status === 403) {
                    // Refused: on a current engine that is a real "no" (scope,
                    // VALORBRAIN_CHECKPOINT=off stays server-side) — never
                    // override it with the built-in cue.
                    err('stop: HTTP 403');
                } else if (r.status >= 200 && r.status < 300) {
                    if (r.json?.policy) writeCaps(home, creds.api, { cue: true, policy: r.json.policy, cueCheckedAt: now });
                    cue = typeof r.json?.checkpoint?.text === 'string' ? r.json.checkpoint.text : null;
                    reset = r.json?.reset === true;
                    resetAt = typeof r.json?.reset_at === 'number' && Number.isFinite(r.json.reset_at) ? r.json.reset_at : null;
                } else {
                    err(`stop: HTTP ${r.status}`);
                }
            } catch (e) {
                err(`stop: ${e?.name === 'TimeoutError' ? 'timed out' : e?.message || 'request failed'}`);
            }
        }
        if (cue) {
            st.checkpoints += 1;
            resetCheckpointWindow(st, now);
            st.awaiting = true;
            st.awaitingAt = now;
            return renderCheckpoint(dialect, cue, payload);
        }
        if (reset) {
            // The agent recorded memory on its own since the last checkpoint:
            // that counts as the checkpoint, without a nudge. When the engine
            // reports the exact write timestamp (`reset_at`), anchor the next
            // window to it (clamped within [previous anchor, now]).
            const floor = st.lastCheckpointAt ?? st.createdAt ?? 0;
            const anchor = resetAt !== null ? Math.min(now, Math.max(floor, Math.floor(resetAt))) : now;
            resetCheckpointWindow(st, anchor);
        }
        return '';
    }
}

function resetCheckpointWindow(st, now) {
    st.lastCheckpointAt = now;
    st.turns = 0;
    st.busyMs = 0;
}

function savedWork(item) {
    const { tool, arguments: args, result } = item;
    const data = result?.structuredContent;
    if (!result || result.isError || data?.error || data?.applied === false || args?.dry_run) return false;
    switch (tool) {
        case 'task_state':
            return ['progress', 'ledger_checkpoint'].includes(args?.action)
                && (data?.recorded === true || result.content?.some(c => c.type === 'text' && /^✓ (?:Progress recorded:|Checkpoint \d+ recorded\.)/.test(c.text)));
        case 'memory_store':
            return !!data?.docid;
        case 'upsert_keyed_fact':
            return !args?.action && !!data?.fact;
        case 'team_handoff':
            return (!args?.action || args.action === 'create') && !!data?.handoff_id;
        case 'record_lesson':
            return !!data?.lesson?.id;
        default:
            return false;
    }
}

// Codex logs nested MCP results separately from the assistant's code and tool
// text. Only trust completed items from this thread AND this turn. Read a
// bounded local tail at Stop when checkpoints are enabled. Never send or log the tail.
export function codexTurnSaved(payload, home, env = {}) {
    const { session_id: thread, turn_id: turn, transcript_path: path } = payload;
    if (!str(thread) || !str(turn) || !str(path) || !home || transcriptChoice(home, 'codex', env) === false) return false;
    let fd;
    try {
        const sessions = realpathSync(join(env.CODEX_HOME || join(home, '.codex'), 'sessions'));
        const file = realpathSync(path);
        if (!file.startsWith(sessions + sep) || !file.endsWith('.jsonl')) return false;
        fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW || 0));
        const stat = fstatSync(fd);
        if (!stat.isFile()) return false;
        const length = Math.min(stat.size, 256 * 1024);
        const tail = Buffer.alloc(length);
        if (readSync(fd, tail, 0, length, stat.size - length) !== length) return false;
        const lines = tail.toString('utf8').split('\n');
        let nextSession = null;
        // A truncated first line and an incomplete last record are not receipts.
        for (let i = lines.length - 1; i >= (length < stat.size ? 1 : 0); --i) {
            if (!lines[i]) continue;
            const event = JSON.parse(lines[i]);
            if (event.type !== 'event_msg') continue;
            const p = event.payload;
            if (p?.type !== 'item_completed') continue;
            if (p.thread_id !== thread || p.turn_id !== turn) return false;
            const item = p.item;
            if (['AgentMessage', 'Reasoning'].includes(item?.type)) continue;
            // A later action may have created new work. Declaring memory
            // use alone is not a durable save, but may follow a real save.
            if (item?.type !== 'McpToolCall' || item.server !== 'valorbrain' || item.status !== 'completed') return false;
            if (item.tool === 'memory_used' && item.result?.structuredContent?.receipt?.recording === 'persisted'
                && !item.result.isError) continue;
            // The engine asks for ledger_next immediately after a checkpoint.
            // Its acknowledgement alone is not evidence of a checkpoint.
            if (nextSession !== null) {
                return item.tool === 'task_state' && item.arguments?.action === 'ledger_checkpoint'
                    && (item.arguments.session ?? '') === nextSession && savedWork(item);
            }
            if (item.tool === 'task_state' && item.arguments?.action === 'ledger_next'
                && str(item.arguments.next) && !item.result?.isError && !item.result?.structuredContent?.error
                && item.result?.content?.some(c => c.type === 'text' && c.text === 'Next: ' + item.arguments.next)) {
                nextSession = item.arguments.session ?? '';
                continue;
            }
            return savedWork(item);
        }
    } catch { /* missing, incomplete, or unfamiliar rollout: keep normal Stop */ }
    finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* already closed */ } } }
    return false;
}

// ─── self-heal off the hot path ──────────────────────────────────────────────
//
// Run directly (`node <dir>/hook.mjs`, which is how launcher.mjs runs it), the
// hook never awaits a heal. When one is due — the 6h throttle, or a cue
// response whose `client_pin` names another version — it spawns its sibling
// `index.mjs heal` detached and exits. That heal reads the SIGNED manifest and,
// for a new pin, downloads the tarball, checks its sha512 against the signed
// integrity and switches current.json (index.mjs, contract C). No npx.

export function healStatePath(home) {
    return join(home, '.valorbrain', 'connect-state.json');
}

export function readHealState(home) {
    return readJson(healStatePath(home)) || {};
}

/**
 * tmp + rename: claimHeal runs on every local hook event, and a reader must
 * never see a half-written file — it would read `{}` and the next write would
 * drop `written` and `hook_clients`.
 */
export function writeHealState(home, state) {
    const path = healStatePath(home);
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    try {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(tmp, JSON.stringify(state));
        renameSync(tmp, path);
    } catch {
        try { unlinkSync(tmp); } catch { /* never written */ }
    }
}

export function healIntervalMs(env = {}) {
    return Number(env.VALORBRAIN_HEAL_INTERVAL_MS || 6 * 60 * MIN);
}

/**
 * The self-heal throttle (`lastHealByHarness` + legacy `lastHealAt` in
 * connect-state.json). Once `lastHealByHarness` is populated, each harness has
 * its own 6h window so an active harness (Claude Code / Codex) never starves
 * sibling harnesses out of automatic contract/rules self-heal. Legacy files
 * with only `lastHealAt` keep honoring `lastHealAt` until the map exists.
 */
export function claimHeal(home, { now = Date.now(), env = {}, force = false, patch = {}, harness = null } = {}) {
    const state = readHealState(home);
    const key = harness ? canonicalHarness(harness) : '';
    const hasMap = Boolean(state.lastHealByHarness && typeof state.lastHealByHarness === 'object');
    const last = key && hasMap ? state.lastHealByHarness[key] : state.lastHealAt;
    if (!force && last && now - last < healIntervalMs(env)) return false;
    const byHarness = key ? { ...(hasMap ? state.lastHealByHarness : {}), [key]: now } : state.lastHealByHarness;
    writeHealState(home, {
        ...state,
        ...patch,
        lastHealAt: now,
        ...(byHarness ? { lastHealByHarness: byHarness } : {}),
    });
    return true;
}

/**
 * Start a process that outlives this one and is never waited for: no shared
 * stdio (the harness waits on our pipes, not on it), its own process group (a
 * harness that kills the hook's group on timeout leaves it alone), no console
 * window on Windows, where `npx` is a .cmd shim only a shell runs. False when
 * it could not start.
 */
export function spawnDetached(command, args, { env = process.env, spawnImpl = spawn } = {}) {
    try {
        const shim = process.platform === 'win32' && command !== process.execPath && !/\.exe$/i.test(command);
        const child = spawnImpl(command, args, { detached: true, stdio: 'ignore', windowsHide: true, shell: shim, env });
        child.on?.('error', () => {});
        child.unref?.();
        return true;
    } catch {
        return false;
    }
}

/**
 * A version the launcher may run: exact semver, 0.11.0 or later. A tag or a
 * range is never run, and earlier releases have no launcher.
 */
export function launcherPin(version) {
    const v = String(version ?? '');
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(v)) return null;
    const [major, minor] = v.split('.').map(Number);
    return major > 0 || minor >= 11 ? v : null;
}

/**
 * Which kiro engine CALLED this hook, from the payload's own casing — verified
 * live (VAL-224 R2): the V3 engine sends hook_event_name in PascalCase
 * (SessionStart / UserPromptSubmit / Stop), the legacy one in camelCase
 * (agentSpawn / userPromptSubmit / stop). Unknown or foreign-dialect names
 * return null: with no signal, the heal protects both sides.
 */
export function kiroEngineFromPayload(payload) {
    const ev = String(payload?.hook_event_name || '');
    if (ev === 'SessionStart' || ev === 'UserPromptSubmit' || ev === 'Stop') return 'v3';
    if (ev === 'agentSpawn' || ev === 'userPromptSubmit' || ev === 'stop') return 'legacy';
    return null;
}

function harnessArg(argv, env = {}) {
    return canonicalHarness(argv.find((a) => a.startsWith('--harness='))?.slice(10) || str(env.VALORBRAIN_HARNESS));
}

/**
 * After the hook's output: when a heal is due (or `force`), spawn the sibling
 * `index.mjs heal --harness=<id>` detached and return. True when one started.
 */
export function kickHeal(argv, payload, deps = {}) {
    const env = deps.env ?? process.env;
    const home = deps.home ?? env.HOME ?? '';
    const harness = harnessArg(argv, env);
    if (!harness || !resolveCredentials({ argv, env, home, harness }).token) return false;
    if (!claimHeal(home, { now: deps.now ?? Date.now(), env, force: deps.force === true, harness })) return false;
    const engine = harness === 'kiro' ? kiroEngineFromPayload(payload) : null;
    const self = deps.self ?? fileURLToPath(import.meta.url);
    return spawnDetached(process.execPath, [join(dirname(self), 'index.mjs'), 'heal', `--harness=${harness}`, ...(engine ? [`--caller-engine=${engine}`] : [])], { env, spawnImpl: deps.spawnImpl });
}

/**
 * A cue or hooks/run response named the engine's pin (`client_pin`). When it is
 * not this version, heal now instead of in up to 6h — once per pin per harness
 * (`pin_hints` in connect-state.json), so a pin that cannot install never loops.
 */
export function noticePin(pin, argv, payload, deps = {}) {
    const env = deps.env ?? process.env;
    const home = deps.home ?? env.HOME ?? '';
    const harness = harnessArg(argv, env);
    const version = launcherPin(pin?.version);
    if (!harness || !version || version === CLIENT_VERSION) return false;
    const state = readHealState(home);
    if (state.pin_hints?.[harness] === version) return false;
    writeHealState(home, { ...state, pin_hints: { ...(state.pin_hints || {}), [harness]: version } });
    return kickHeal(argv, payload, { ...deps, force: true });
}

// ─── request identity (contract D) ───────────────────────────────────────────

/** `X-ValorBrain-Client-State`: what this install knows it is stuck on ('' when nothing). */
function clientState(home, harness) {
    const s = readHealState(home);
    const blocked = s.update_blocked?.[harness];
    if (blocked && Number.isInteger(blocked.scope)) return `blocked-scope=${blocked.scope}`;
    return s.needs_reinstall?.[harness] ? 'needs-reinstall' : '';
}

/**
 * Who the person declares in the harness's environment (ADR-084 §1): env →
 * header. VALORBRAIN_SOURCE_AGENT is an explicit persona and outranks the
 * harness id this client always declares; VALORBRAIN_AGENT_LANE is the lane.
 * Run kind, requester and team go through `runHeaders`, one rule for them.
 * Encoded by `headerLabel` (UTF-8 bytes, any script); a value with an
 * invisible character is dropped, never sent mangled, and never breaks the hook.
 */
const IDENTITY_ENV_HEADERS = [
    ['VALORBRAIN_SOURCE_AGENT', 'x-source-agent'],
    ['VALORBRAIN_AGENT_LANE', 'x-agent-lane'],
];
const IDENTITY_HEADER_MAX_CHARS = 120;

/**
 * Headers every hosted request carries: client and version, harness, install
 * id (from this harness's connect.json entry) and, when stuck, the client
 * state. No hostname, path or anything personal. Never used for auth: the
 * harness id names the writer (the engine ranks it above the token's persona),
 * and tenant, user and authority still come from the token.
 */
export function clientHeaders(home, harness, version = CLIENT_VERSION, env = process.env) {
    const id = canonicalHarness(harness);
    const headers = { 'x-valorbrain-client': `connect/${version}` };
    if (id) headers['x-valorbrain-harness'] = id;
    const install = readCredsFile(home).harnesses[id]?.install_id;
    if (INSTALL_ID.test(String(install ?? ''))) headers['x-valorbrain-install'] = install;
    const state = id ? clientState(home, id) : '';
    if (state) headers['x-valorbrain-client-state'] = state;
    for (const [name, header] of IDENTITY_ENV_HEADERS) {
        const value = headerLabel(env[name], IDENTITY_HEADER_MAX_CHARS);
        if (value) headers[header] = value;
    }
    return headers;
}

// ─── run kind, requester, team (ADR-084) ─────────────────────────────────────
//
// The engine keeps routine and pipeline output out of OTHER agents' feeds.
// A hook declares `x-run-kind` only when its harness says the run is not a
// person's session; an interactive one sends nothing (the engine infers
// `conversation`). VALORBRAIN_RUN_KIND set by the operator always wins. The
// vocabulary is the engine's (`runKindFromSignals`, src/hooks/run-authorship.ts):
// a subagent, a flush and a tool/a2a call are pieces of another run and decide
// nothing.

const RUN_KINDS = new Set(['conversation', 'routine', 'pipeline']);
/** omp ExtensionContext.mode of a one-shot run (`omp -p`, `--mode json`). */
const ROUTINE_RUN_MODES = new Set(['print', 'json']);
/** Claude Code entrypoints of a program, not a person (`sdk-ts`, `sdk-cli`, `mcp`). */
const ROUTINE_ENTRYPOINT = /^(?:sdk(?:-|$)|mcp$)/;
/** Hermes session sources that run on their own schedule or as a one-shot call. */
const ROUTINE_SESSION_SOURCES = new Set(['oneshot', 'cron', 'batch', 'kanban', 'api']);
/** Hermes session sources an external system pushed. */
const PIPELINE_SESSION_SOURCES = new Set(['webhook']);
const REQUESTED_BY_MAX_CHARS = 120;

const lowerLabel = (v) => str(v).toLowerCase();

/** Control and format characters (bidi overrides, zero-width), line and paragraph separators. */
const INVISIBLE_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

/**
 * A label as a header value: the text's UTF-8 bytes, one per char (a latin-1
 * ByteString, which fetch accepts), so any script arrives intact — the engine
 * decodes UTF-8 (`headerText`). Trimmed, capped at `max` code points. A value
 * with an invisible character (control, format, line separator) is dropped
 * whole, never sent with it removed. '' when nothing is left.
 */
export function headerLabel(raw, max = 0) {
    const v = str(raw);
    if (!v || INVISIBLE_CHARS.test(v)) return '';
    const capped = max ? Array.from(v).slice(0, max).join('').trim() : v;
    return Buffer.from(capped, 'utf8').toString('latin1');
}

/** Claude Code: whether a person attends the session beats the entrypoint name. */
function unattended(attended, entrypoint) {
    const a = lowerLabel(attended);
    if (a === '0' || a === 'false') return true;
    if (a === '1' || a === 'true') return false;
    return ROUTINE_ENTRYPOINT.test(lowerLabel(entrypoint));
}

/**
 * The run kind this hook knows: a valid VALORBRAIN_RUN_KIND; else `pipeline`
 * for a webhook session source; else `routine` for an unattended or SDK/MCP
 * Claude Code session (payload or hook env), an omp `print`/`json` run, a
 * Hermes `cron` context or oneshot/cron/batch/kanban/api source, a `codex
 * exec`/SDK rollout and the scripted runs headlessRun sees (`gemini -p` or CI,
 * `kiro-cli --no-interactive`, `cursor-agent -p`, `grok -p`). '' when nothing
 * says so.
 * `ancestors` is called only for the harnesses headlessRun reads it for.
 */
export function inferRunKind(dialect, env = {}, payload = {}, ancestors = () => []) {
    const explicit = lowerLabel(env.VALORBRAIN_RUN_KIND);
    if (RUN_KINDS.has(explicit)) return explicit;
    const p = payload && typeof payload === 'object' ? payload : {};
    const source = lowerLabel(p.session_source ?? p.sessionSource);
    if (PIPELINE_SESSION_SOURCES.has(source)) return 'pipeline';
    // Payload signals vote on their own (engine rule); only the hook env lets attended beat the entrypoint.
    if (unattended(p.session_attended ?? p.sessionAttended, '') || ROUTINE_ENTRYPOINT.test(lowerLabel(p.entrypoint))) return 'routine';
    if (ROUTINE_RUN_MODES.has(lowerLabel(p.run_mode ?? p.runMode ?? p.mode))) return 'routine';
    if (lowerLabel(p.agent_context ?? p.agentContext) === 'cron') return 'routine';
    if (ROUTINE_SESSION_SOURCES.has(source)) return 'routine';
    if (dialect === 'claude' && unattended(env.CLAUDE_CODE_SESSION_ATTENDED, env.CLAUDE_CODE_ENTRYPOINT)) return 'routine';
    if (dialect === 'codex' && codexExecRollout(str(p.transcript_path))) return 'routine';
    if (HEADLESS_CLI[dialect] && headlessRun(dialect, env, ancestors())) return 'routine';
    return '';
}

/** `x-run-kind` (VALORBRAIN_RUN_KIND over `runKind`), `x-requested-by` and `x-agent-team`, each only when known. */
export function runHeaders(runKind = '', env = {}) {
    const headers = {};
    const explicit = lowerLabel(env.VALORBRAIN_RUN_KIND);
    const kind = RUN_KINDS.has(explicit) ? explicit : RUN_KINDS.has(runKind) ? runKind : '';
    if (kind) headers['x-run-kind'] = kind;
    const requestedBy = headerLabel(env.VALORBRAIN_REQUESTED_BY, REQUESTED_BY_MAX_CHARS);
    if (requestedBy) headers['x-requested-by'] = requestedBy;
    const team = headerLabel(env.VALORBRAIN_AGENT_TEAM);
    if (team) headers['x-agent-team'] = team;
    return headers;
}

// ─── transcript upload (opt-in, decision 18) ─────────────────────────────────
//
// With `send_transcript` on, the Stop hook of a harness whose transcript the
// engine can read hands it to /api/v1/hooks/run — `episode-extractor`
// (conversation doc + episodes), then `decision-extractor` — as the
// self-hosted Stop hooks do with the local file. The hook only decides and
// spawns `transcript-upload` detached; it never waits for the upload.
//
// Which harnesses, and where each Stop finds its transcript:
//   Claude Code   transcript_path (Claude JSONL)
//   Grok          transcriptPath (ACP session updates)
//   Codex         transcript_path (rollout JSONL)
//   Gemini CLI    transcript_path (session JSONL; older CLIs: one JSON file)
//   Cursor        transcript_path / CURSOR_TRANSCRIPT_PATH, else by
//                 conversation_id under ~/.cursor/projects/<workspace>/agent-transcripts
//   Kiro          no path in the payload: found by session_id under ~/.kiro/sessions
//   OpenCode      the plugin's Claude-format JSONL (transcript_path)
// A Stop uploads only through its own harness's hook file: Cursor running
// Claude's settings.json, or Grok running Cursor's, is the other harness's
// dialect and uploads through its own file.

const TRANSCRIPT_DIALECT = {
    'claude-code': 'claude', grok: 'grok', codex: 'codex', 'gemini-cli': 'gemini',
    cursor: 'cursor', kiro: 'kiro', opencode: 'text',
};
/** Harnesses whose Stop hook uploads the session transcript when `send_transcript` is on. */
export const STOP_TRANSCRIPT_HARNESSES = Object.keys(TRANSCRIPT_DIALECT);
/** Later uploads of a session: at most one per this interval (growth required). */
const TRANSCRIPT_INTERVAL_MS = 10 * MIN;
/** First upload of a session: after this many completed turns (a one-shot `-p` run never uploads). */
const TRANSCRIPT_FIRST_AFTER_STOPS = 3;
/** Per harness: 8 uploads × 2 calls = 16 of the engine's 40 hooks/run per token per 10 min. */
const TRANSCRIPT_WINDOW_MS = 10 * MIN;
const TRANSCRIPT_MAX_UPLOADS_PER_WINDOW = 8;
/** Extraction runs an LLM; p95 was ~2 min self-hosted. Detached, so nobody waits. */
const TRANSCRIPT_REQUEST_TIMEOUT_MS = 180_000;
const TRANSCRIPT_BACKOFF_MS = { 401: 6 * 60 * MIN, 403: 6 * 60 * MIN, 413: 6 * 60 * MIN, 429: 30 * MIN };

function writeJsonAtomic(path, value) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    renameSync(tmp, path);
}

function transcriptHarnessPath(home, harness) {
    return join(stateDir(home), `transcript-${harness}.json`);
}

export function logConnect(home, line) {
    try { appendFileSync(join(home, '.valorbrain', 'connect.log'), `${new Date().toISOString()} [valorbrain] ${line}\n`); } catch { /* fail-open */ }
}

/**
 * Under a per-harness lock: count this Stop for the session and decide whether
 * its transcript is due. When due, the attempt is recorded before anything is
 * sent (like the heal throttle): two Stops never both upload, and a failing
 * upload is not retried on every turn.
 */
export function claimTranscriptUpload(home, { harness, key, size, stopId = '', now = Date.now() }) {
    const lock = acquireLock(home, `transcript-${harness}`, now);
    if (!lock) return false;
    try {
        const sessionPath = join(stateDir(home), `${key}.transcript.json`);
        const st = { stops: 0, lastSize: 0, lastAt: null, lastStopId: null, ...(readJson(sessionPath) || {}) };
        // The same Stop delivered through two hook files counts once.
        if (stopId && stopId === st.lastStopId) return false;
        st.stops += 1;
        if (stopId) st.lastStopId = stopId;
        const h = readJson(transcriptHarnessPath(home, harness)) || {};
        const window = (Array.isArray(h.uploads) ? h.uploads : []).filter((t) => now - t < TRANSCRIPT_WINDOW_MS);
        const due = size > st.lastSize
            && (typeof st.lastAt === 'number' ? now - st.lastAt >= TRANSCRIPT_INTERVAL_MS : st.stops >= TRANSCRIPT_FIRST_AFTER_STOPS)
            && !(typeof h.backoffUntil === 'number' && now < h.backoffUntil)
            && window.length < TRANSCRIPT_MAX_UPLOADS_PER_WINDOW;
        if (due) {
            st.lastSize = size;
            st.lastAt = now;
            writeJsonAtomic(transcriptHarnessPath(home, harness), { ...h, uploads: [...window, now] });
        }
        writeJsonAtomic(sessionPath, st);
        return due;
    } catch {
        return false;
    } finally {
        releaseLock(lock);
    }
}

/** Session and conversation ids that may name a file: no separators, no dots. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The first line of a file as JSON (at most `max` bytes read); null when it is not one. */
function firstJsonLine(path, max = 1024 * 1024) {
    let fd;
    try {
        fd = openSync(path, 'r');
        const chunks = [];
        let total = 0;
        const buf = Buffer.alloc(64 * 1024);
        while (total < max) {
            const n = readSync(fd, buf, 0, buf.length, total);
            if (n <= 0) break;
            const nl = buf.subarray(0, n).indexOf(0x0a);
            chunks.push(Buffer.from(buf.subarray(0, nl < 0 ? n : nl)));
            total += n;
            if (nl >= 0) break;
        }
        const v = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        return v && typeof v === 'object' ? v : null;
    } catch {
        return null;
    } finally {
        if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ }
    }
}

/**
 * A Codex rollout that is not a person's main session: `codex exec` (also what
 * the Codex SDK runs), `codex mcp-server`, an SDK client of the app-server, or
 * a sub-agent thread. Read from the rollout's `session_meta` line; a rollout
 * that does not start with one is not classified as a person's session either.
 */
export function codexScriptedRollout(path) {
    const meta = codexSessionMeta(path);
    if (!meta) return true;
    if (codexSubagentMeta(meta)) return true;
    return codexExecMeta(meta);
}

/**
 * A rollout of a scripted Codex run (`codex exec`, the SDK, `codex
 * mcp-server`): the run kind is `routine`. A sub-agent thread says nothing
 * about the run, and a rollout without `session_meta` (or none yet) is unknown.
 */
export function codexExecRollout(path) {
    const meta = path ? codexSessionMeta(path) : null;
    return !!meta && !codexSubagentMeta(meta) && codexExecMeta(meta);
}

function codexSessionMeta(path) {
    const first = firstJsonLine(path);
    const meta = first?.type === 'session_meta' ? first.payload : null;
    return meta && typeof meta === 'object' ? meta : null;
}

// { source: { subagent: { thread_spawn … } } } or thread_source: 'subagent'
const codexSubagentMeta = (meta) => (meta.source && typeof meta.source === 'object') || meta.thread_source === 'subagent';
const codexExecMeta = (meta) => meta.source === 'exec' || meta.source === 'mcp' || /sdk/i.test(str(meta.originator));

/** A Gemini CLI conversation file recorded for a sub-agent (`kind: "subagent"`). */
export function geminiSubagentSession(path) {
    const head = path.endsWith('.json') ? readJson(path) : firstJsonLine(path);
    return head?.kind === 'subagent';
}

/**
 * Kiro's Stop names the session but not the file. Kiro CLI 3.0 / `--v3`:
 * `~/.kiro/sessions/<sha256(cwd)[:16]>/<sess_…>/messages.jsonl` (any workspace
 * directory, when the cwd hash misses). The legacy engine:
 * `~/.kiro/sessions/cli/<id>.jsonl`, whose `<id>.json` marks the sessions an ACP
 * client opened (`session_created_reason: "subagent"`) — those are not uploaded.
 * A sub-agent's own execution lives inside its parent's directory, so no Stop
 * id resolves to it.
 */
export function kiroTranscriptPath(home, payload) {
    const sid = str(payload?.session_id);
    if (!home || !SAFE_ID.test(sid)) return '';
    const root = join(home, '.kiro', 'sessions');
    if (sid.startsWith('sess_')) {
        const cwd = str(payload.cwd);
        if (cwd) {
            const guess = join(root, createHash('sha256').update(cwd).digest('hex').slice(0, 16), sid, 'messages.jsonl');
            if (existsSync(guess)) return guess;
        }
        try {
            for (const d of readdirSync(root)) {
                const p = join(root, d, sid, 'messages.jsonl');
                if (existsSync(p)) return p;
            }
        } catch { /* no sessions directory */ }
        return '';
    }
    const p = join(root, 'cli', `${sid}.jsonl`);
    if (!existsSync(p)) return '';
    return readJson(join(root, 'cli', `${sid}.json`))?.session_created_reason === 'subagent' ? '' : p;
}

/** Cursor's project directory name for a workspace path (its own rule: non-alphanumerics → '-'). */
export function cursorProjectSlug(workspace) {
    return str(workspace).replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
}

/** Cursor's main-conversation transcript: the payload's path, else found by conversation id. JSONL only. */
export function cursorTranscriptPath(home, payload, env = {}) {
    const given = str(payload?.transcript_path) || str(env.CURSOR_TRANSCRIPT_PATH);
    if (given) return given.endsWith('.jsonl') ? given : '';
    const id = str(payload?.conversation_id);
    const roots = Array.isArray(payload?.workspace_roots) ? payload.workspace_roots : [];
    const workspace = str(roots[0]) || str(env.CURSOR_PROJECT_DIR);
    if (!home || !SAFE_ID.test(id) || !workspace) return '';
    const dir = join(home, '.cursor', 'projects', cursorProjectSlug(workspace), 'agent-transcripts');
    for (const p of [join(dir, `${id}.jsonl`), join(dir, id, `${id}.jsonl`)]) {
        if (existsSync(p)) return p;
    }
    return '';
}

/** Where this Stop's transcript is, by dialect; '' when there is none to send. */
export function transcriptPathFor(dialect, payload, { home, env = {} } = {}) {
    const p = payload || {};
    switch (dialect) {
        case 'kiro': return kiroTranscriptPath(home, p);
        case 'cursor': return cursorTranscriptPath(home, p, env);
        default: return str(p.transcript_path) || str(p.transcriptPath);
    }
}

/**
 * Command lines of this process's ancestors, nearest first, from one `ps`
 * (Linux, macOS). Empty on Windows or when `ps` fails.
 */
export function ancestorCommands({ pid = process.ppid, platform = process.platform, spawnSyncImpl = spawnSync } = {}) {
    if (platform === 'win32') return [];
    let out = '';
    try {
        const r = spawnSyncImpl('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'args='], { encoding: 'utf-8', timeout: 2000, windowsHide: true });
        out = typeof r?.stdout === 'string' ? r.stdout : '';
    } catch { return []; }
    return ancestorsFromTable(out, pid);
}

/** `pid ppid args` lines → the args of `pid` and its ancestors, nearest first. */
export function ancestorsFromTable(table, pid) {
    const procs = new Map();
    for (const line of String(table).split('\n')) {
        const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        if (m) procs.set(Number(m[1]), { ppid: Number(m[2]), args: m[3].trim() });
    }
    const chain = [];
    for (let p = Number(pid), hops = 0; procs.has(p) && hops < 12; hops++) {
        const proc = procs.get(p);
        chain.push(proc.args);
        if (proc.ppid === p) break;
        p = proc.ppid;
    }
    return chain;
}

const baseName = (token) => token.split(/[\\/]/).pop().toLowerCase();

// ─── a hook run by a program it was not installed for (FB-0542) ──────────────
//
// Devin CLI reads other harnesses' hook files and runs them as its own. Its log
// says `hooks discovery: ... by_provider=[claude=9,devin=6]`, and a hook command
// runs as a child of `devin acp`, with DEVIN_PROJECT_DIR beside the
// CLAUDE_PROJECT_DIR it emulates (3000.17.16, observed on 11/12/2026). A hook
// installed with `--harness=claude-code` told the engine, from inside a Devin
// session, that Claude Code was running.

/**
 * Between a hook and the program that started it: a shell, `env`, npm running an npx-era hook, our
 * own launcher (by where the installer and npm put it, not by any file called hook.mjs).
 */
function hookWrapper(args) {
    const tokens = args.split(/\s+/).filter(Boolean);
    const first = baseName(tokens[0] ?? '');
    if (['sh', 'bash', 'zsh', 'dash', 'fish', 'env', 'npm', 'npx'].includes(first)) return true;
    if (!['node', 'node.exe', 'bun'].includes(first)) return false;
    return tokens.some((t) =>
        /(?:^|[\\/])(?:\.valorbrain[\\/]bin[\\/]connect|@valorbrain[\\/]connect)[\\/](?:[^\\/]+[\\/])?(?:launcher|hook|index)\.mjs$/.test(t)
        || /[\\/]npm[\\/]bin[\\/]np[mx]-cli\.js$/.test(t));
}

/**
 * Devin's own process. Its executable is the first word of the command line (`devin`, `<path>/devin
 * acp ...`); when a directory of the path has a space in it the first word is only a fragment, so the
 * whole line is read too: `<path>/devin` with nothing or `acp` after it, and nothing that looks like an
 * option before the name — another program with a path ending in `/devin` among its arguments is not Devin.
 */
const DEVIN_COMMAND_LINE = /^(?:(?!\s-).)*?[\\/]devin(?:\.exe)?(?:\s+acp(?:\s|$)|\s*$)/i;
const isDevinProcess = (args) => /^devin(?:\.exe)?$/.test(baseName(args.split(/\s+/)[0] ?? '')) || DEVIN_COMMAND_LINE.test(args);

/**
 * Who runs this hook, as far as it can be told:
 *   ''        the program it was installed for (no sign of another one);
 *   'devin'   Devin, running a hook installed for another harness;
 *   'other'   Devin's variable is in the environment, but the nearest program is not Devin (a Claude Code
 *             started inside a Devin session inherits the environment and is still Claude Code);
 *   'unknown' the variable is there and the ancestors could not settle it (Windows, a failed `ps`, only
 *             wrappers in sight).
 * `ancestors` is called (one `ps`) only when the variable is there.
 */
export function hookHost(harness, env = {}, ancestors = () => []) {
    if (harness === 'devin' || !str(env.DEVIN_PROJECT_DIR)) return '';
    for (const args of ancestors()) {
        if (isDevinProcess(args)) return 'devin';
        if (!hookWrapper(args)) return 'other';
    }
    return 'unknown';
}

/** The program really running this hook when it is not the one the hook was installed for; '' otherwise. */
export function hostHarness(harness, env = {}, ancestors = () => []) {
    return hookHost(harness, env, ancestors) === 'devin' ? 'devin' : '';
}

/**
 * Whether `host` has a ValorBrain hook of its own for this moment: a command of its hooks file that runs
 * `hook <the same event>` with `--harness=<host>`, as the installer writes it. Per event, because a host
 * that wires only some of them still needs the imported copy for the rest.
 */
export function ownHookInstalled(home, host, name) {
    if (host !== 'devin' || !home) return false;
    const hooks = readJson(join(home, '.config', 'devin', 'config.json'))?.hooks;
    if (!hooks || typeof hooks !== 'object') return false;
    const event = normalizeEvent(name);
    return Object.values(hooks)
        .flatMap((groups) => (Array.isArray(groups) ? groups : []))
        .flatMap((group) => (Array.isArray(group?.hooks) ? group.hooks : []))
        .some((h) => {
            const tokens = str(h?.command).replace(/["']/g, '').split(/\s+/);
            const at = tokens.indexOf('hook');
            if (at < 0 || !tokens.includes(`--harness=${host}`)) return false;
            const own = str(tokens[at + 1]);
            return own === name || (event !== null && normalizeEvent(own) === event);
        });
}

/** Gemini CLI options that take a value (0.43 yargs): the token after them is not a query. */
const GEMINI_VALUE_FLAGS = new Set([
    '-m', '--model', '-p', '--prompt', '-i', '--prompt-interactive', '-w', '--worktree', '--approval-mode',
    '--policy', '--admin-policy', '--allowed-mcp-server-names', '--allowed-tools', '-e', '--extensions',
    '-r', '--resume', '--session-file', '--session-id', '--delete-session', '--include-directories',
    '-o', '--output-format', '--fake-responses', '--record-responses',
]);

/** Gemini's own headless rule (isHeadlessMode) on its argv: `-p`/`--prompt`, or a query with no `-i`. */
function geminiArgsHeadless(args) {
    if (args.some((a) => a === '-p' || a === '--prompt' || a.startsWith('--prompt='))) return true;
    if (args.some((a) => a === '-i' || a === '--prompt-interactive' || a.startsWith('--prompt-interactive='))) return false;
    for (let i = 0; i < args.length; i++) {
        if (GEMINI_VALUE_FLAGS.has(args[i])) { i++; continue; }
        if (!args[i].startsWith('-')) return true;
    }
    return false;
}

/** Grok Build's single-turn flags (`grok --help`, 1.0.97): `-p`/`--single [<PROMPT>]`, `--prompt-file`, `--prompt-json`. */
const GROK_SINGLE_TURN = /^(?:-p|--single|--prompt-file|--prompt-json)(?:=|$)/;

/** Per harness: the CLI's process (by argv token) and its flags for a scripted, non-interactive run. */
const HEADLESS_CLI = {
    gemini: { entry: (t) => ['gemini', 'gemini.js'].includes(baseName(t)), headless: geminiArgsHeadless },
    kiro: { entry: (t) => ['kiro-cli', 'kiro-cli-chat'].includes(baseName(t)), headless: (args) => args.includes('--no-interactive') },
    cursor: {
        entry: (t) => baseName(t) === 'cursor-agent' || /cursor-agent[\\/]versions[\\/][^\\/]+[\\/]index\.js$/.test(t),
        headless: (args) => args.some((a) => a === '-p' || a === '--print'),
    },
    // Grok Build is one native binary: the installer links ~/.grok/bin/grok and
    // ~/.grok/bin/agent to ~/.grok/downloads/grok-<os>-<arch>, and ps shows the
    // name it was started by. It runs the Stop hook as its own child (`sh -c`).
    grok: {
        entry: (t) => ['grok', 'agent'].includes(baseName(t)) || /^grok-(?:linux|macos|darwin)-(?:x86_64|aarch64|arm64)$/.test(baseName(t)),
        headless: (args) => args.some((a) => GROK_SINGLE_TURN.test(a)),
    },
    // Antigravity CLI (`agy --help`, 1.5.22): `-p`/`--print`/`--prompt` runs a
    // single prompt non-interactively (distinct from `--prompt-interactive` / `--print-timeout`).
    antigravity: {
        entry: (t) => ['agy', 'antigravity'].includes(baseName(t)),
        headless: (args) => args.some((a) => /^(?:-p|--print|--prompt)(?:=|$)/.test(a)),
    },
};

/**
 * A scripted run of a harness whose Stop payload does not say so: `gemini -p`
 * (or a query argument, or CI — Gemini's own headless rule),
 * `kiro-cli chat --no-interactive`, `cursor-agent -p`, `grok -p` (or
 * `--single`, `--prompt-file`, `--prompt-json`). Read from the argv of the
 * harness process that spawned this hook.
 */
export function headlessRun(dialect, env = {}, ancestors = []) {
    if (dialect === 'gemini' && env.GEMINI_CLI_INTEGRATION_TEST !== 'true' && (env.CI === 'true' || env.GITHUB_ACTIONS === 'true')) return true;
    const cli = HEADLESS_CLI[dialect];
    if (!cli) return false;
    for (const cmd of ancestors) {
        const tokens = String(cmd).trim().split(/\s+/);
        const at = tokens.findIndex(cli.entry);
        if (at >= 0) return cli.headless(tokens.slice(at + 1));
    }
    return false;
}

/**
 * Stop hook: when the opt-in is on and the transcript is due, spawn the
 * detached uploader. Only a person's main session uploads: SDK and
 * non-interactive runs, sub-agents and continuations of a block never do.
 */
function kickTranscriptUpload({ env, home, now, harness, dialect, payload, sessionId, key, state, deps, ancestors }) {
    if (!harness || !sessionId || TRANSCRIPT_DIALECT[harness] !== dialect) return false;
    if (!transcriptSharing(home, harness, env)) return false;
    // Claude Code: SDK/-p runs, and every session it marks unattended
    // (CLAUDE_CODE_SESSION_ATTENDED=0: also background/daemon sessions and a
    // claude started by another claude).
    const attended = dialect === 'claude' ? str(env.CLAUDE_CODE_SESSION_ATTENDED) : '';
    if (dialect === 'claude' && (/^sdk/i.test(str(env.CLAUDE_CODE_ENTRYPOINT)) || attended === '0')) return false;
    if (!isGenuineCompletion(dialect, payload) || isContinuation(payload, state, now)) return false;
    const path = transcriptPathFor(dialect, payload, { home, env });
    if (!path) return false;
    let size = 0;
    try { size = statSync(path).size; } catch { return false; }
    // A whole-file JSON transcript (older Gemini CLIs) cannot be cut to the cap.
    if (size > MAX_TRANSCRIPT_BYTES && !path.endsWith('.jsonl')) return false;
    if (dialect === 'codex' && codexScriptedRollout(path)) return false;
    if (dialect === 'gemini' && geminiSubagentSession(path)) return false;
    if (HEADLESS_CLI[dialect] && headlessRun(dialect, env, ancestors())) return false;
    const stopId = str(payload.generation_id) || str(payload.promptId) || str(payload.turn_id);
    if (!claimTranscriptUpload(home, { harness, key, size, stopId, now })) return false;
    const cwd = payloadWorkspace(payload, env);
    const self = deps.self ?? fileURLToPath(import.meta.url);
    return spawnDetached(process.execPath, [
        self, 'transcript-upload', `--harness=${harness}`, `--session=${sessionId}`, `--transcript=${path}`,
        ...(cwd ? [`--cwd=${cwd}`] : []), ...(attended === '1' ? ['--attended=1'] : []),
    ], { env, spawnImpl: deps.spawnImpl });
}

/**
 * Detached: POST the transcript to /api/v1/hooks/run (episode-extractor, then
 * decision-extractor) with this harness's token. Never logs content: one
 * connect.log line per failure, and 401/403/413/429 back the harness off.
 * Returns the hooks that succeeded.
 */
export async function uploadTranscript(argv, deps = {}) {
    const env = deps.env ?? process.env;
    const home = deps.home ?? env.HOME ?? '';
    const fetchImpl = deps.fetchImpl ?? ((u, i) => fetch(u, i));
    const sleepImpl = deps.sleep ?? defaultSleep;
    const now = deps.now ?? Date.now();
    const arg = (name) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) || '';
    const harness = canonicalHarness(arg('harness'));
    const sessionId = arg('session');
    const path = arg('transcript');
    if (!harness || !sessionId || !path) return [];
    const creds = resolveCredentials({ argv: [], env, home, harness });
    if (!creds.token) return [];
    let transcript;
    try { transcript = readTranscriptCapped(path); } catch { return []; }
    // `--attended`: the harness's own word that a person is at this session
    // (Claude Code's CLAUDE_CODE_SESSION_ATTENDED); the engine keeps facts from
    // human-typed turns only when it is "1".
    const attended = arg('attended');
    const input = {
        sessionId, hookEventName: 'Stop',
        ...(arg('cwd') ? { workingDir: arg('cwd') } : {}),
        ...(attended === '1' || attended === '0' ? { sessionAttended: attended } : {}),
    };
    const done = [];
    for (const hook of ['episode-extractor', 'decision-extractor']) {
        let status = 0;
        try {
            const res = await fetchWithTransientRetry(`${creds.api}/api/v1/hooks/run`, {
                method: 'POST',
                // The detached uploader has no payload: only a person's main
                // session uploads, so the run kind is only the operator's env.
                headers: { ...clientHeaders(home, harness, CLIENT_VERSION, env), ...runHeaders('', env), 'content-type': 'application/json', authorization: `Bearer ${creds.token}` },
                body: JSON.stringify({ hook, input, transcript }),
            }, TRANSCRIPT_REQUEST_TIMEOUT_MS, fetchImpl, deps.sleep ?? defaultSleep, HOOK_RUN_RETRY_POLICY);
            status = res.status;
            let json = null;
            try { json = JSON.parse(await res.text()); } catch { /* not JSON */ }
            if (json?.client_pin) {
                try { noticePin(json.client_pin, [`--harness=${harness}`], {}, { env, home, spawnImpl: deps.spawnImpl, self: deps.self }); } catch { /* fail-open */ }
            }
        } catch (e) {
            logConnect(home, `transcript ${harness}: ${hook} ${e?.name === 'TimeoutError' ? 'timed out' : 'request failed'}`);
            return done;
        }
        if (status >= 200 && status < 300) { done.push(hook); continue; }
        const backoff = TRANSCRIPT_BACKOFF_MS[status];
        logConnect(home, `transcript ${harness}: ${hook} HTTP ${status}${backoff ? ` — uploads paused ${Math.round(backoff / MIN)} min` : ''}`);
        if (backoff) {
            const lock = acquireLock(home, `transcript-${harness}`, now);
            try {
                writeJsonAtomic(transcriptHarnessPath(home, harness), { ...(readJson(transcriptHarnessPath(home, harness)) || {}), backoffUntil: now + backoff });
            } catch { /* fail-open */ } finally { releaseLock(lock); }
        }
        return done;
    }
    return done;
}

/** Parse the harness payload from stdin ('' or invalid JSON → {}). */
export async function readStdinPayload(stdin = process.stdin) {
    if (stdin.isTTY) return {};
    const chunks = [];
    for await (const chunk of stdin) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf-8').trim();
    if (!raw) return {};
    try {
        const v = JSON.parse(raw);
        return v && typeof v === 'object' ? v : {};
    } catch {
        return {};
    }
}

// ─── direct entry point ──────────────────────────────────────────────────────
// `node <this file> hook <name> --harness=<id>`: how launcher.mjs runs the
// current version (it points process.argv[1] here), and how a 0.10 local copy
// ran. `transcript-upload` is spawned by the Stop hook. Imported by index.mjs
// or the tests, none of this runs.

function invokedDirectly() {
    try {
        return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
        return false;
    }
}

if (invokedDirectly()) {
    const [command, ...rest] = process.argv.slice(2);
    if (command === 'hook') {
        readStdinPayload()
            .then(async (payload) => {
                const code = await runHook(rest, {
                    payload,
                    clientVersion: CLIENT_VERSION,
                    onPinHint: (pin) => noticePin(pin, rest, payload),
                });
                try { kickHeal(rest, payload); } catch { /* fail-open */ }
                return code;
            })
            .then((code) => process.exit(code))
            .catch(() => process.exit(0));
    } else if (command === 'transcript-upload') {
        uploadTranscript(rest).catch(() => null).finally(() => process.exit(0));
    } else {
        process.stderr.write('usage: node hook.mjs hook <session-start|prompt|stop|subagent-start> --harness=<id>\n');
        process.exitCode = 2;
    }
}
