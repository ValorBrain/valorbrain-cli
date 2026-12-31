// Hook client, protocol v2 (ADR-058). Run: npm test (node --test test/)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    acquireLock, codexTurnSaved, focusPromptFacts, loadState, payloadWorkspace, validProjectSlug, detectDialect, fallbackCue, localDecide, readCreds, removeCreds, renderCheckpoint, renderContext,
    renderSilentStop, requestTimeoutMs, resolveCredentials, runHook, sessionKey, writeCreds, DEFAULT_POLICY,
} from '../hook.mjs';

const MIN = 60_000;
const T0 = Date.parse('2026-09-29T12:00:00Z');
const homes = [];
function home() {
    const h = mkdtempSync(join(tmpdir(), 'vb-connect-'));
    homes.push(h);
    return h;
}
process.on('exit', () => { for (const h of homes) rmSync(h, { recursive: true, force: true }); });

/** A fake API: records calls, answers per path. */
function api(handlers = {}) {
    const calls = [];
    const fetchImpl = async (url, init) => {
        const path = new URL(url).pathname;
        const body = init?.body ? JSON.parse(init.body) : null;
        calls.push({ path, body, headers: init?.headers || {} });
        const h = handlers[path];
        if (!h) return new Response('not found', { status: 404 });
        const r = await h(body);
        return r instanceof Response ? r : Response.json(r);
    };
    return { calls, fetchImpl };
}

const HARNESSES = ['claude-code', 'codex', 'kiro', 'gemini-cli', 'cursor', 'grok', 'antigravity', 'devin'];
function withCreds(h) {
    for (const harness of HARNESSES) writeCreds(h, { api: 'https://api.example', token: 'vbm_secret', harness });
    return h;
}

async function run(argv, { h, payload = {}, env = {}, now = T0, fake }) {
    const out = [];
    const err = [];
    const code = await runHook(argv, {
        env, home: h, payload, now, fetchImpl: fake.fetchImpl,
        out: (s) => out.push(s), err: (s) => err.push(s),
    });
    return { code, out: out.join('\n'), err };
}

// ── dialects ───────────────────────────────────────────────────────────────

test('dialect comes from the payload before the file that invoked us', () => {
    // Cursor loads ~/.claude/settings.json; Grok loads ~/.cursor/hooks.json.
    assert.equal(detectDialect({ hook_event_name: 'stop' }, { CURSOR_VERSION: '2.1' }, 'claude-code'), 'cursor');
    assert.equal(detectDialect({ conversation_id: 'c', generation_id: 'g' }, {}, 'claude-code'), 'cursor');
    assert.equal(detectDialect({ hookEventName: 'stop', stopHookActive: false }, {}, 'cursor'), 'grok');
    assert.equal(detectDialect({ hookEventName: 'SessionStart', conversationId: 'c1', artifactDirectoryPath: '/a' }, {}, 'antigravity'), 'antigravity');
    assert.equal(detectDialect({ hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'hi' }, {}, ''), 'antigravity');
    assert.equal(detectDialect({ hookEventName: 'Stop', executionNum: 0, terminationReason: 'NO_TOOL_CALL', continuationActive: false }, {}, ''), 'antigravity');
    assert.equal(detectDialect({}, {}, 'agy'), 'antigravity');
    assert.equal(detectDialect({}, {}, 'antigravity-cli'), 'antigravity');
    assert.equal(detectDialect({ hook_event_name: 'UserPromptSubmit' }, {}, 'devin'), 'claude');
    assert.equal(detectDialect({}, {}, 'devin-cli'), 'claude');
    assert.equal(detectDialect({ hook_event_name: 'AfterAgent' }, {}, ''), 'gemini');
    assert.equal(detectDialect({}, { GEMINI_SESSION_ID: 's' }, 'claude-code'), 'gemini');
    assert.equal(detectDialect({ hook_event_name: 'agentSpawn' }, {}, ''), 'kiro');
    assert.equal(detectDialect({ hook_event_name: 'stop', assistant_response: 'x' }, {}, ''), 'kiro');
    assert.equal(detectDialect({ hook_event_name: 'Stop' }, {}, 'codex'), 'codex');
    assert.equal(detectDialect({ hook_event_name: 'UserPromptSubmit' }, {}, ''), 'claude');
    assert.equal(detectDialect({ prompt: 'x' }, {}, 'opencode', 'text'), 'text');
});

test('context rendering per dialect', () => {
    assert.deepEqual(JSON.parse(renderContext('claude', 'prompt', 'CTX', { hook_event_name: 'UserPromptSubmit' })), {
        hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'CTX' },
    });
    // The event name follows the payload, so a mis-wired event still validates.
    assert.equal(JSON.parse(renderContext('codex', 'prompt', 'CTX', { hook_event_name: 'SessionStart' })).hookSpecificOutput.hookEventName, 'SessionStart');
    assert.equal(renderContext('claude', 'prompt', ''), '');
    assert.equal(JSON.parse(renderContext('gemini', 'prompt', 'CTX')).hookSpecificOutput.hookEventName, 'BeforeAgent');
    assert.equal(renderContext('gemini', 'prompt', ''), '{}');
    assert.deepEqual(JSON.parse(renderContext('antigravity', 'session_start', 'CTX')), {
        injectSteps: [{ systemMessage: { systemMessage: 'CTX' } }],
    });
    assert.deepEqual(JSON.parse(renderContext('antigravity', 'prompt', 'CTX')), {
        injectSteps: [{ systemMessage: { systemMessage: 'CTX' } }],
    });
    assert.equal(renderContext('antigravity', 'prompt', ''), '{}');
    assert.deepEqual(JSON.parse(renderContext('cursor', 'session_start', 'CTX')), { additional_context: 'CTX' });
    assert.equal(renderContext('cursor', 'prompt', 'CTX'), '{}');
    assert.equal(renderContext('kiro', 'prompt', 'CTX'), 'CTX');
    assert.equal(renderContext('grok', 'session_start', 'CTX'), '');
});

test('checkpoint rendering per dialect', () => {
    // Claude Code: the non-error channel ("Stop hook feedback"), never decision:block ("Stop hook error").
    assert.deepEqual(JSON.parse(renderCheckpoint('claude', 'CUE', { hook_event_name: 'Stop' })),
        { hookSpecificOutput: { hookEventName: 'Stop', additionalContext: 'CUE' } });
    assert.deepEqual(JSON.parse(renderCheckpoint('claude', 'CUE')),
        { hookSpecificOutput: { hookEventName: 'Stop', additionalContext: 'CUE' } });
    // hookEventName must match the event that ran, or Claude Code rejects the output.
    assert.deepEqual(JSON.parse(renderCheckpoint('claude', 'CUE', { hook_event_name: 'SubagentStop' })),
        { hookSpecificOutput: { hookEventName: 'SubagentStop', additionalContext: 'CUE' } });
    assert.deepEqual(JSON.parse(renderCheckpoint('codex', 'CUE')), { decision: 'block', reason: 'CUE' });
    assert.deepEqual(JSON.parse(renderCheckpoint('grok', 'CUE')), { decision: 'block', reason: 'CUE' });
    assert.deepEqual(JSON.parse(renderCheckpoint('kiro', 'CUE')), { decision: 'block', reason: 'CUE' });
    assert.deepEqual(JSON.parse(renderCheckpoint('gemini', 'CUE')), { decision: 'deny', reason: 'CUE' });
    assert.deepEqual(JSON.parse(renderCheckpoint('antigravity', 'CUE')), { decision: 'continue', reason: 'CUE' });
    assert.deepEqual(JSON.parse(renderCheckpoint('cursor', 'CUE')), { followup_message: 'CUE' });
    assert.equal(renderCheckpoint('text', 'CUE'), '');
    assert.equal(renderSilentStop('gemini'), '{}');
    assert.equal(renderSilentStop('antigravity'), '{}');
    assert.equal(renderSilentStop('claude'), '');
    assert.match(fallbackCue('mcp_valorbrain_'), /`mcp_valorbrain_memory_store`/);
});

// ── credentials ────────────────────────────────────────────────────────────

test('credentials: one 0600 entry per harness; the base always comes with its token', () => {
    const h = home();
    const path = writeCreds(h, { api: 'https://api.example/mcp', token: 'vbm_kiro', harness: 'kiro' });
    writeCreds(h, { api: 'https://other.example', token: 'vbm_claude', harness: 'claude-code' });
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.deepEqual(readCreds(h, 'kiro'), { token: 'vbm_kiro', api: 'https://api.example' });
    assert.equal(readCreds(h, 'codex'), null);
    assert.equal(readCreds(h), null);
    // Two harnesses, two tenants: each reads only its own entry.
    assert.deepEqual(resolveCredentials({ argv: [], env: {}, home: h, harness: 'claude-code' }), {
        token: 'vbm_claude', api: 'https://other.example', source: 'connect',
    });
    assert.equal(resolveCredentials({ argv: [], env: {}, home: h, harness: 'gemini-cli' }).token, null);
    // argv/env tokens never borrow a stored base.
    assert.deepEqual(resolveCredentials({ argv: ['--token=vbm_argv'], env: {}, home: h, harness: 'kiro' }), {
        token: 'vbm_argv', api: 'https://valorbrain-api.valor.digital', source: 'argv',
    });
    assert.equal(resolveCredentials({ argv: [], env: { VALORBRAIN_TOKEN: 'vbm_env', VALORBRAIN_API_URL: 'https://env.example' }, home: h, harness: 'kiro' }).api, 'https://env.example');
    const onlyCli = home();
    mkdirSync(join(onlyCli, '.valorbrain'), { recursive: true });
    writeFileSync(join(onlyCli, '.valorbrain', 'config.json'), JSON.stringify({ api_key: 'vb_cli', engine_url: 'https://engine.example/' }));
    assert.deepEqual(resolveCredentials({ argv: [], env: {}, home: onlyCli, harness: 'kiro' }), { token: 'vb_cli', api: 'https://engine.example', source: 'config' });
    assert.equal(resolveCredentials({ argv: [], env: {}, home: home(), harness: 'kiro' }).token, null);
});

test('removing one harness keeps the others; the file goes with the last', () => {
    const h = home();
    writeCreds(h, { api: 'https://a', token: 'vbm_a', harness: 'kiro' });
    writeCreds(h, { api: 'https://b', token: 'vbm_b', harness: 'codex' });
    assert.equal(removeCreds(h, 'kiro'), true);
    assert.equal(readCreds(h, 'kiro'), null);
    assert.equal(readCreds(h, 'codex').token, 'vbm_b');
    assert.equal(removeCreds(h, 'codex'), true);
    assert.equal(existsSync(join(h, '.valorbrain', 'connect.json')), false);
});

// ── context moments ────────────────────────────────────────────────────────

const focusFixture = [
    'Changed facts stay here', '<funnel>', 'Keyed facts:',
    '- atlas.site@2026-11-30: The new site is active.',
    '- ops.storage@2026-11-12: The file server was upgraded on Friday after maintenance.',
    '- misc.security@2026-11-02: Private networks only.',
    '- misc.old@2026-11-01: Nunca remova a revisão.',
    '- docs.remote@2026-11-30: Atlas migration in progress.',
    'Episodes:', '- unrelated prose', '</funnel>', 'Other blocks',
].join('\n');

test('focus keeps local, sensitive and requested facts and preserves surrounding blocks', () => {
    const r = focusPromptFacts(focusFixture, 'Atlas site', ['atlas']);
    assert.equal(r.references, 1);
    assert.equal(r.context, focusFixture
        .replace(/^- ops\.storage.+\n/m, '')
        .replace('Episodes:', 'Other dated references (keyed_facts_as_of): ops.storage@2026-11-12\nEpisodes:'));
    for (const prompt of ['Atlas storage', 'atlas ops.storage', 'continue', 'vamos mudar o foco para storage']) {
        assert.equal(focusPromptFacts(focusFixture, prompt, ['atlas']).context, focusFixture);
    }
});

test('focus leaves unanchored, ambiguous, multiline and unfamiliar formats intact', () => {
    for (const context of [
        focusFixture.replace('atlas.site', 'other.site'),
        focusFixture.replace('Episodes:', '  continuation'),
        focusFixture.replace('ops.storage@', 'no date '),
        focusFixture + '\n<funnel>\n</funnel>',
        focusFixture.replace('</funnel>', ''),
        focusFixture.replace('Keyed facts:', 'News:'),
    ]) {
        assert.deepEqual(focusPromptFacts(context, 'Atlas site', ['atlas']), { context, references: 0 });
    }
    assert.equal(focusPromptFacts(focusFixture, 'atlas', [null, false, 'it']).context, focusFixture);
});

test('focus is scoped by longest real directory, opt-in and prompt-only, with local counters', async () => {
    const h = withCreds(home());
    const root = join(h, 'app'), child = join(root, 'sub'), sibling = join(h, 'app2');
    mkdirSync(child, { recursive: true });
    mkdirSync(sibling);
    const config = join(h, '.valorbrain', 'context-focus.json');
    const call = async (session_id, cwd, enabled, env = {}, start = false) => {
        const path = '/api/v1/hooks/cue';
        const fake = api({ [path]: () => ({ ok: true, context: focusFixture }) });
        const payload = { session_id, cwd, prompt: 'Atlas site', hook_event_name: start ? 'SessionStart' : 'UserPromptSubmit' };
        const r = await run([start ? 'session-start' : 'prompt', '--harness=codex'], { h, fake, payload, env });
        const context = JSON.parse(r.out).hookSpecificOutput.additionalContext;
        assert.equal(fake.calls.filter(c => c.path === path).length, 1);
        assert.equal(JSON.stringify(fake.calls).includes(root), false);
        const stats = loadState(h, sessionKey('codex', payload), T0).focusStats;
        if (enabled) {
            assert.equal(context, focusPromptFacts(focusFixture, 'Atlas site', ['atlas']).context);
            assert.deepEqual(stats, { prompts: 1, compacted: 1, before: focusFixture.length, after: context.length, references: 1, changed: 0, revisited: 0, resumeHints: 0 });
        } else {
            assert.equal(context, focusFixture);
            assert.equal(stats, undefined);
        }
    };
    await call('default', child, false);
    writeFileSync(config, '{');
    await call('broken', child, false);
    writeFileSync(config, JSON.stringify({ projects: [
        null, { root: 'app', topics: ['atlas'] }, { root, topics: ['atlas'] }, { root: h + '/missing', topics: [] },
    ] }));
    await call('sibling', sibling, false);
    await call('relative', 'app', false);
    await call('off', root, false, { VALORBRAIN_CONTEXT_FOCUS: 'off' });
    await call('start', root, false, {}, true);
    await call('subdir', child, true);
    writeFileSync(config, JSON.stringify({ projects: [{ root, topics: ['other'] }, { root: child, topics: ['atlas'] }] }));
    await call('specific', child, true);
});

function focusRunner(resume) {
    const h = withCreds(home());
    writeFileSync(join(h, '.valorbrain', 'context-focus.json'), JSON.stringify({
        projects: [{ root: h, topics: ['atlas'], resume }],
    }));
    return async (prompt, { context = focusFixture, env, harness = 'codex', session_id = 'pilot' } = {}) => {
        const fake = api({ '/api/v1/hooks/cue': () => ({ ok: true, context }) });
        const payload = { session_id, cwd: h, hook_event_name: 'UserPromptSubmit', prompt };
        const r = await run(['prompt', '--harness=' + harness], { h, fake, payload, env });
        assert.equal(fake.calls.filter(c => c.path === '/api/v1/hooks/cue').length, 1);
        assert.ok(!JSON.stringify(fake.calls).includes('rollout-7'));
        const state = loadState(h, sessionKey(harness === 'claude-code' ? 'claude' : harness, payload), T0);
        return { context: JSON.parse(r.out).hookSpecificOutput.additionalContext, state };
    };
}

test('focus preserves a changed reference, even for a correction on the same day', async () => {
    for (const context of [focusFixture.replace('11-12', '11-13'), focusFixture.replace('Friday', 'Sunday')]) {
        const send = focusRunner();
        const first = await send('atlas');
        assert.equal(Object.keys(first.state.focusRefs).length, 1);
        assert.doesNotMatch(JSON.stringify(first.state), /ops\.storage|Friday|vbm_secret/);
        const second = await send('atlas', { context });
        assert.equal(second.context, context);
        assert.equal(second.state.focusStats.changed, 1);
        assert.equal(second.state.focusRefs, undefined);
    }
});

test('focus signals a direct follow-up without inferring that the previous decision was wrong', async () => {
    const send = focusRunner();
    await send('atlas');
    const hit = await send('ops.storage');
    assert.equal(hit.context, focusFixture);
    assert.equal(hit.state.focusStats.revisited, 1);
    assert.equal((await send('ops.storage')).state.focusStats.revisited, 1);
    await send('atlas');
    assert.equal((await send('ops.storage', { env: { VALORBRAIN_TOKEN: 'new-account' } })).state.focusStats.revisited, 1);
    assert.equal((await send('atlas', { session_id: '' })).state.focusRefs, undefined);
});

test('resume hints require a matching topic, explicit continuation and locally selected harness', async () => {
    const config = { topic: 'orion', session: 'rollout-7', harnesses: ['codex', 'claude-code'] };
    const send = focusRunner(config);
    for (const prompt of ['Continue Atlas', 'Orion', 'Não continuar Orion', 'Continue', 'Continue Orion não', 'Continue Atlas e Orion']) {
        assert.doesNotMatch((await send(prompt)).context, /rollout-7/);
    }
    const hint = await send('Pode continuar evoluindo Orion');
    assert.ok(hint.context.startsWith(focusFixture));
    assert.match(hint.context, /valorbrain__task_state action="read" session="rollout-7"/);
    assert.equal(hint.state.focusStats.resumeHints, 1);
    assert.doesNotMatch(JSON.stringify(hint.state), /rollout-7/);
    assert.equal((await send('Resume Orion')).context, focusFixture);
    assert.match((await send('Resume Orion', { harness: 'claude-code' })).context, /session="rollout-7"/);
    assert.equal((await send('Resume Orion', { session_id: 'b', env: { VALORBRAIN_CONTEXT_FOCUS: 'off' } })).context, focusFixture);
    for (const bad of [{ session: 'malformed"\n' }, { harnesses: ['kiro'] }, { session: ['invalid'] }]) {
        const other = focusRunner({ ...config, ...bad });
        assert.equal((await other('Continue Orion')).context, focusFixture);
    }
});

test('prompt: LLM-free cue, token only in the Authorization header', async () => {
    const h = withCreds(home());
    const fake = api({ '/api/v1/hooks/cue': () => ({ ok: true, context: '<vault-context>x</vault-context>', policy: DEFAULT_POLICY }) });
    const r = await run(['prompt', '--harness=claude-code'], {
        h, fake, payload: { hook_event_name: 'UserPromptSubmit', session_id: 's1', prompt: 'how do we deploy?' },
    });
    assert.equal(r.code, 0);
    assert.equal(JSON.parse(r.out).hookSpecificOutput.additionalContext, '<vault-context>x</vault-context>');
    const call = fake.calls[0];
    assert.equal(call.path, '/api/v1/hooks/cue');
    assert.deepEqual(call.body, { harness: 'claude-code', session_id: 's1', event: 'prompt', prompt: 'how do we deploy?' });
    assert.equal(call.headers.authorization, 'Bearer vbm_secret');
    assert.ok(!JSON.stringify(call.body).includes('vbm_secret'));
});

test('older engine: cue 404 falls back to memory_prepare and is remembered', async () => {
    const h = withCreds(home());
    const fake = api({
        '/mcp': () => ({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'legacy ctx' }] } }),
    });
    const payload = { hook_event_name: 'userPromptSubmit', session_id: 'k1', prompt: 'status?' };
    const a = await run(['prompt', '--harness=kiro'], { h, fake, payload });
    assert.equal(a.out, 'legacy ctx');
    assert.deepEqual(fake.calls.map((c) => c.path), ['/api/v1/hooks/cue', '/mcp']);
    const b = await run(['prompt', '--harness=kiro'], { h, fake, payload, now: T0 + MIN });
    assert.equal(b.out, 'legacy ctx');
    assert.deepEqual(fake.calls.map((c) => c.path), ['/api/v1/hooks/cue', '/mcp', '/mcp']);
});

test('grok and cursor prompts cost no request (they cannot inject)', async () => {
    const h = withCreds(home());
    const fake = api({ '/api/v1/hooks/cue': () => ({ context: 'never' }) });
    await run(['session-start', '--harness=grok'], { h, fake, payload: { hookEventName: 'session_start', sessionId: 'g' } });
    await run(['prompt', '--harness=claude-code'], { h, fake, payload: { conversation_id: 'c', generation_id: 'g1', prompt: 'x' } });
    assert.equal(fake.calls.length, 0);
});

test('no credentials: silent, one stderr line, exit 0', async () => {
    const fake = api();
    const r = await run(['prompt', '--harness=kiro'], { h: home(), fake, payload: { prompt: 'x' } });
    assert.equal(r.code, 0);
    assert.equal(r.out, '');
    assert.equal(r.err.length, 1);
    assert.equal(fake.calls.length, 0);
});

// ── stop: the checkpoint ───────────────────────────────────────────────────

function stopApi(over = {}) {
    return api({
        '/api/v1/hooks/cue': (body) => (body.event === 'stop'
            ? { ok: true, checkpoint: { text: 'CUE', version: '1' }, verdict: { fire: true, why: 'due' }, policy: DEFAULT_POLICY, ...over }
            : { ok: true, context: '', policy: DEFAULT_POLICY }),
    });
}

function codexRollout(h) {
    const dir = join(h, '.codex', 'sessions');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'rollout.jsonl');
    const payload = { hook_event_name: 'Stop', session_id: 'thread-1', turn_id: 'turn-3', transcript_path: path };
    const write = (...items) => writeFileSync(path, items.map(item => JSON.stringify({
        type: 'event_msg',
        payload: { type: 'item_completed', thread_id: payload.session_id, turn_id: payload.turn_id, item },
    })).join('\n') + '\n');
    return { payload, write };
}

const mcp = (tool, args, data) => ({
    type: 'McpToolCall', server: 'valorbrain', tool, status: 'completed',
    arguments: args, result: { structuredContent: data },
});
const progress = {
    ...mcp('task_state', { action: 'progress' }),
    result: { content: [{ type: 'text', text: '✓ Progress recorded: done' }] },
};
const used = mcp('memory_used', {}, { receipt: { recording: 'persisted' } });

test('Codex: recorded progress followed by a receipt avoids a due Stop without spending a reminder', async () => {
    const h = withCreds(home());
    const fake = stopApi();
    const { payload, write } = codexRollout(h);
    write(progress, used, { type: 'Reasoning' }, { type: 'AgentMessage' });
    const stop = (id, minute) => run(['stop', '--harness=codex'], {
        h, fake, payload: { ...payload, turn_id: 'turn-' + id }, now: T0 + minute * MIN,
    });
    for (const [id, minute] of [[1, 0], [2, 3], [3, 11]]) assert.equal((await stop(id, minute)).out, '');
    assert.equal(fake.calls.length, 0);
    // A new turn is counted immediately (no lingering continuation flag).
    for (const [id, minute] of [[4, 12], [5, 20]]) assert.equal((await stop(id, minute)).out, '');
    assert.deepEqual(JSON.parse((await stop(6, 22)).out), { decision: 'block', reason: 'CUE' });
    const { state } = fake.calls.at(-1).body;
    assert.equal(state.turns, 3);
    assert.equal(state.checkpoints, 0);
    assert.equal(state.last_checkpoint_at, T0 + 11 * MIN);
});

test('Codex: an early save resets the window before a follow-up can trigger a reminder', async () => {
    const h = withCreds(home());
    const fake = stopApi();
    const { payload, write } = codexRollout(h);
    const stop = (id, minute) => run(['stop', '--harness=codex'], {
        h, fake, payload: { ...payload, turn_id: id }, now: T0 + minute * MIN,
    });
    await stop('first', 0);
    write(progress, used);
    await stop(payload.turn_id, 7);
    write(used);
    assert.equal((await stop('follow-up', 12)).out, '');
    assert.equal(fake.calls.length, 0);
    await stop('next', 14);
    assert.equal(JSON.parse((await stop('due', 18)).out).decision, 'block');
    assert.equal(fake.calls[0].body.state.last_checkpoint_at, T0 + 7 * MIN);
});

test('Codex: a next step must follow a verified checkpoint on the same ledger', () => {
    const h = home();
    const { payload, write } = codexRollout(h);
    const checkpoint = { ...progress, arguments: { action: 'ledger_checkpoint', session: 'one' },
        result: { content: [{ type: 'text', text: '✓ Checkpoint 2 recorded. Name what it unblocks next (action ledger_next).' }] } };
    const next = { ...progress, arguments: { action: 'ledger_next', session: 'one', next: 'Review' },
        result: { content: [{ type: 'text', text: 'Next: Review' }] } };
    write(checkpoint, next, used);
    assert.equal(codexTurnSaved(payload, h), true);
    assert.equal(codexTurnSaved(payload, h, { VALORBRAIN_SEND_TRANSCRIPT: 'off' }), false);
    for (const items of [
        [next], [progress, next], [checkpoint, { ...next, status: 'failed' }],
        [checkpoint, { ...next, arguments: { ...next.arguments, session: 'two' } }],
        [checkpoint, { ...next, arguments: { ...next.arguments, next: 'Publish' } }],
        [checkpoint, { ...next, result: { ...next.result, isError: true } }],
    ]) {
        write(...items, used);
        assert.equal(codexTurnSaved(payload, h), false);
    }
});

test('Codex: only a confirmed durable write counts, not usage or a write attempt', () => {
    const h = home();
    const { payload, write } = codexRollout(h);
    for (const item of [
        progress, mcp('memory_store', {}, { docid: '#abc' }),
        mcp('upsert_keyed_fact', {}, { fact: { id: 1 } }),
        mcp('record_lesson', {}, { lesson: { id: 'a' } }),
        mcp('team_handoff', { action: 'create' }, { handoff_id: 'id' }),
        { ...progress, arguments: { action: 'ledger_checkpoint' },
            result: { content: [{ type: 'text', text: '✓ Checkpoint 2 recorded.' }] } },
    ]) {
        write(item);
        assert.equal(codexTurnSaved(payload, h), true, item.tool);
    }
    for (const item of [
        used, { ...progress, server: 'other' }, { ...progress, status: 'failed' },
        { ...progress, result: { ...progress.result, isError: true } },
        { ...progress, arguments: { action: 'read' } },
        mcp('memory_store', {}, { error: 'timeout' }),
        mcp('upsert_keyed_fact', {}, { applied: false, fact: {} }),
        mcp('upsert_keyed_fact', { action: 'check' }, { fact: {} }),
        { type: 'AgentMessage', text: JSON.stringify(progress) },
    ]) {
        write(item);
        assert.equal(codexTurnSaved(payload, h), false, item.tool);
    }
    write(progress, { type: 'CommandExecution' }, used);
    assert.equal(codexTurnSaved(payload, h), false);
    write(progress, { ...used, status: 'failed' });
    assert.equal(codexTurnSaved(payload, h), false);
});

test('Codex: missing evidence, wrong turn, other sessions and incomplete tails keep normal behavior', () => {
    const h = home();
    const { payload, write } = codexRollout(h);
    assert.equal(codexTurnSaved(payload, h), false);
    write(progress);
    for (const override of [{ turn_id: '' }, { turn_id: 'other' }, { session_id: 'other' }]) {
        assert.equal(codexTurnSaved({ ...payload, ...override }, h), false);
    }
    const outside = join(h, 'outside.jsonl');
    const event = readFileSync(payload.transcript_path, 'utf8');
    writeFileSync(outside, event);
    assert.equal(codexTurnSaved({ ...payload, transcript_path: outside }, h), false);
    writeFileSync(payload.transcript_path, event + '{"type":');
    assert.equal(codexTurnSaved(payload, h), false);
    const huge = JSON.stringify({ type: 'response_item', text: 'a'.repeat(300_000) }) + '\n';
    writeFileSync(payload.transcript_path, event + huge);
    assert.equal(codexTurnSaved(payload, h), false);
    writeFileSync(payload.transcript_path, huge + event);
    assert.equal(codexTurnSaved(payload, h), true);
});

test('kiro: checkpoint after enough work, and its continuation is not checkpointed', async () => {
    const h = withCreds(home());
    const fake = stopApi();
    const stop = { hook_event_name: 'stop', session_id: 'k-sess', assistant_response: 'done' };
    await run(['session-start', '--harness=kiro'], { h, fake, payload: { hook_event_name: 'agentSpawn', session_id: 'k-sess' } });
    // Two turns: not enough work, and no request spent deciding that.
    for (const t of [1, 2]) {
        const r = await run(['stop', '--harness=kiro'], { h, fake, payload: stop, now: T0 + t * MIN });
        assert.equal(r.out, '');
    }
    assert.equal(fake.calls.filter((c) => c.body?.event === 'stop').length, 0);
    // Third turn after the interval: due → block with the server's cue.
    const fire = await run(['stop', '--harness=kiro'], { h, fake, payload: stop, now: T0 + 11 * MIN });
    assert.deepEqual(JSON.parse(fire.out), { decision: 'block', reason: 'CUE' });
    const sent = fake.calls.find((c) => c.body?.event === 'stop').body.state;
    assert.equal(sent.turns, 3);
    assert.equal(sent.session_started_at, T0);
    // Kiro has no stop_hook_active: the next Stop is our continuation → silent.
    const cont = await run(['stop', '--harness=kiro'], { h, fake, payload: stop, now: T0 + 12 * MIN });
    assert.equal(cont.out, '');
    // And a fresh stretch of work starts from zero.
    for (const t of [13, 14]) {
        const r = await run(['stop', '--harness=kiro'], { h, fake, payload: stop, now: T0 + t * MIN });
        assert.equal(r.out, '');
    }
});

test('claude: stop_hook_active is never checkpointed, even when due', async () => {
    const h = withCreds(home());
    const fake = stopApi();
    const base = { hook_event_name: 'Stop', session_id: 'c-sess' };
    for (const t of [1, 2, 3]) await run(['stop', '--harness=claude-code'], { h, fake, payload: { ...base, stop_hook_active: true }, now: T0 + t * 11 * MIN });
    assert.equal(fake.calls.length, 0);
});

test('a one-shot run never ends in a checkpoint, however long; two long turns do', async () => {
    const h = withCreds(home());
    const fake = stopApi();
    const prompt = { session_id: 'long', hook_event_name: 'UserPromptSubmit', prompt: 'refactor everything' };
    const stop = { session_id: 'long', hook_event_name: 'Stop' };
    await run(['prompt', '--harness=claude-code'], { h, fake, payload: prompt, now: T0 });
    const one = await run(['stop', '--harness=claude-code'], { h, fake, payload: stop, now: T0 + 30 * MIN });
    assert.equal(one.out, ''); // `claude -p "…"`: its final message is somebody's output
    await run(['prompt', '--harness=claude-code'], { h, fake, payload: prompt, now: T0 + 31 * MIN });
    const two = await run(['stop', '--harness=claude-code'], { h, fake, payload: stop, now: T0 + 40 * MIN });
    assert.deepEqual(JSON.parse(two.out), { hookSpecificOutput: { hookEventName: 'Stop', additionalContext: 'CUE' } });
});

test('SDK-driven Claude Code (headless): stop stays silent', async () => {
    const h = withCreds(home());
    const fake = stopApi();
    const p = { hook_event_name: 'Stop', session_id: 'sdk' };
    for (const t of [1, 2, 3, 11]) {
        const r = await run(['stop', '--harness=claude-code'], { h, fake, payload: p, env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' }, now: T0 + t * MIN });
        assert.equal(r.out, '');
    }
    assert.equal(fake.calls.length, 0);
});

test('an engine that predates the cue and refuses read-scoped POSTs (403) still gets recall', async () => {
    const h = withCreds(home());
    const fake = api({
        '/api/v1/hooks/cue': () => new Response(JSON.stringify({ code: 'insufficient_scope' }), { status: 403 }),
        '/mcp': () => ({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'legacy ctx' }] } }),
    });
    const r = await run(['prompt', '--harness=kiro'], { h, fake, payload: { hook_event_name: 'userPromptSubmit', session_id: 'k403', prompt: 'status?' } });
    assert.equal(r.out, 'legacy ctx');
});

test('server says the agent already wrote memory: no nudge, counters restart', async () => {
    const h = withCreds(home());
    const fake = stopApi({ checkpoint: null, reset: true, verdict: { fire: false, why: 'recent_writes' } });
    const p = { hook_event_name: 'Stop', session_id: 'w' };
    for (const t of [1, 2]) await run(['stop', '--harness=claude-code'], { h, fake, payload: p, now: T0 + t * MIN });
    const r = await run(['stop', '--harness=claude-code'], { h, fake, payload: p, now: T0 + 11 * MIN });
    assert.equal(r.out, '');
    // Reset: the next two stops are not due, so no further stop requests.
    const before = fake.calls.length;
    for (const t of [12, 13]) await run(['stop', '--harness=claude-code'], { h, fake, payload: p, now: T0 + t * MIN });
    assert.equal(fake.calls.length, before);
});

test('older engine at stop: built-in cue with the harness tool prefix', async () => {
    const h = withCreds(home());
    const fake = api(); // everything 404
    const p = { hook_event_name: 'stop', session_id: 'old', assistant_response: 'x' };
    for (const t of [1, 2]) await run(['stop', '--harness=kiro'], { h, fake, payload: p, now: T0 + t * MIN });
    const r = await run(['stop', '--harness=kiro'], { h, fake, payload: p, now: T0 + 11 * MIN });
    const out = JSON.parse(r.out);
    assert.equal(out.decision, 'block');
    assert.match(out.reason, /`mcp_valorbrain_memory_store`/);
});

test('network failure at stop: silent, counters kept for the next stop', async () => {
    const h = withCreds(home());
    let fail = true;
    const fake = api({ '/api/v1/hooks/cue': () => { if (fail) throw new Error('ECONNRESET'); return { checkpoint: { text: 'CUE' }, policy: DEFAULT_POLICY }; } });
    const p = { hook_event_name: 'Stop', session_id: 'net' };
    for (const t of [1, 2]) await run(['stop', '--harness=claude-code'], { h, fake, payload: p, now: T0 + t * MIN });
    const a = await run(['stop', '--harness=claude-code'], { h, fake, payload: p, now: T0 + 11 * MIN });
    assert.equal(a.out, '');
    assert.equal(a.err.length, 1);
    fail = false;
    const b = await run(['stop', '--harness=claude-code'], { h, fake, payload: p, now: T0 + 12 * MIN });
    assert.deepEqual(JSON.parse(b.out), { hookSpecificOutput: { hookEventName: 'Stop', additionalContext: 'CUE' } });
});

test('cursor: followup_message; aborted turns and duplicate deliveries do not count', async () => {
    const h = withCreds(home());
    const fake = stopApi();
    const p = (gen, status = 'completed') => ({ hook_event_name: 'stop', conversation_id: 'conv', generation_id: gen, status, loop_count: 0 });
    await run(['stop', '--harness=cursor'], { h, fake, payload: p('g1'), now: T0 + MIN });
    await run(['stop', '--harness=claude-code'], { h, fake, payload: p('g1'), now: T0 + MIN });            // same Stop via Claude's file
    await run(['stop', '--harness=cursor'], { h, fake, payload: p('g2', 'aborted'), now: T0 + 2 * MIN }); // not a completion
    await run(['stop', '--harness=cursor'], { h, fake, payload: p('g3'), now: T0 + 3 * MIN });
    const notYet = await run(['stop', '--harness=cursor'], { h, fake, payload: p('g4'), now: T0 + 4 * MIN });
    assert.equal(notYet.out, '{}'); // 3 genuine turns, but inside the 10 min interval
    const fire = await run(['stop', '--harness=cursor'], { h, fake, payload: p('g5'), now: T0 + 11 * MIN });
    assert.deepEqual(JSON.parse(fire.out), { followup_message: 'CUE' });
});

test('gemini: deny with the cue; silent stop still prints JSON', async () => {
    const h = withCreds(home());
    const fake = stopApi();
    const p = { hook_event_name: 'AfterAgent', session_id: 'gem', prompt: 'x', prompt_response: 'y' };
    const first = await run(['stop', '--harness=gemini-cli'], { h, fake, payload: p, now: T0 + MIN });
    assert.equal(first.out, '{}');
    await run(['stop', '--harness=gemini-cli'], { h, fake, payload: p, now: T0 + 2 * MIN });
    const fire = await run(['stop', '--harness=gemini-cli'], { h, fake, payload: p, now: T0 + 11 * MIN });
    assert.deepEqual(JSON.parse(fire.out), { decision: 'deny', reason: 'CUE' });
    const retry = await run(['stop', '--harness=gemini-cli'], { h, fake, payload: { ...p, stop_hook_active: true }, now: T0 + 12 * MIN });
    assert.equal(retry.out, '{}');
});

test('grok: only end_turn stops count; the session-end Stop is ignored', async () => {
    const h = withCreds(home());
    const fake = stopApi();
    const p = (reason) => ({ hookEventName: 'stop', sessionId: 'gk', stopHookActive: false, reason });
    for (const t of [1, 2]) await run(['stop', '--harness=grok'], { h, fake, payload: p('end_turn'), now: T0 + t * MIN });
    const end = await run(['stop', '--harness=grok'], { h, fake, payload: p('shutdown'), now: T0 + 11 * MIN });
    assert.equal(end.out, '');
    const fire = await run(['stop', '--harness=grok'], { h, fake, payload: p('end_turn'), now: T0 + 12 * MIN });
    assert.deepEqual(JSON.parse(fire.out), { decision: 'block', reason: 'CUE' });
});

test('a Stop already owned by another process is left alone', async () => {
    const h = withCreds(home());
    const fake = stopApi();
    const p = { hook_event_name: 'Stop', session_id: 'locked' };
    const key = sessionKey('claude', p, {});
    assert.ok(acquireLock(h, key, T0));
    const r = await run(['stop', '--harness=claude-code'], { h, fake, payload: p, now: T0 + MIN });
    assert.equal(r.out, '');
    assert.ok(!existsSync(join(h, '.valorbrain', 'state', 'hooks', `${key}.json`)));
});

test('localDecide mirrors the server policy', () => {
    const s = { turns: 3, busyMs: 0, checkpoints: 0, createdAt: T0, lastCheckpointAt: null };
    assert.equal(localDecide(s, DEFAULT_POLICY, T0 + 11 * MIN), true);
    assert.equal(localDecide(s, DEFAULT_POLICY, T0 + 5 * MIN), false);
    assert.equal(localDecide({ ...s, checkpoints: 6 }, DEFAULT_POLICY, T0 + 11 * MIN), false);
    assert.equal(localDecide(s, { ...DEFAULT_POLICY, max_per_session: 0 }, T0 + 11 * MIN), false);
    assert.equal(localDecide({ ...s, turns: 1, busyMs: 9 * MIN }, DEFAULT_POLICY, T0 + 11 * MIN), false);
    assert.equal(localDecide({ ...s, turns: 2, busyMs: 9 * MIN }, DEFAULT_POLICY, T0 + 11 * MIN), true);
    // Floors survive a permissive server policy.
    assert.equal(localDecide({ ...s, turns: 1 }, { ...DEFAULT_POLICY, min_turns: 1, min_interval_ms: 0 }, T0 + 11 * MIN), false);
    assert.equal(localDecide({ ...s, lastCheckpointAt: T0 + 11 * MIN - 30_000 }, { ...DEFAULT_POLICY, min_interval_ms: 0 }, T0 + 11 * MIN), false);
});

test('state files are private', async () => {
    if (process.platform === 'win32') return;
    const h = withCreds(home());
    const fake = stopApi();
    const p = { hook_event_name: 'Stop', session_id: 'perm' };
    await run(['stop', '--harness=claude-code'], { h, fake, payload: p, now: T0 + MIN });
    const key = sessionKey('claude', p, {});
    const file = join(h, '.valorbrain', 'state', 'hooks', `${key}.json`);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(file, 'utf-8')).turns, 1);
});


test('VALORBRAIN_CHECKPOINT=off on the machine: stop is silent and costs nothing', async () => {
    const h = withCreds(home());
    const fake = stopApi();
    const p = { hook_event_name: 'Stop', session_id: 'off' };
    for (const t of [1, 2, 3, 11]) {
        const r = await run(['stop', '--harness=claude-code'], { h, fake, payload: p, env: { VALORBRAIN_CHECKPOINT: 'off' }, now: T0 + t * MIN });
        assert.equal(r.out, '');
    }
    assert.equal(fake.calls.length, 0);
});

// ── request budget (VAL-195, ressalva do Qa) ────────────────────────────────

test('context requests fit the harness 10s cut: cold npx ~3.4s + ≤4s of network', () => {
    assert.equal(requestTimeoutMs('prompt', {}), 4000);
    assert.equal(requestTimeoutMs('session_start', {}), 4000);
    assert.equal(requestTimeoutMs('stop', {}), 4000);
    assert.ok(3_400 + requestTimeoutMs('prompt', {}) < 10_000);
    // escape hatch for slow private networks still wins
    assert.equal(requestTimeoutMs('prompt', { VALORBRAIN_HOOK_TIMEOUT_MS: '9000' }), 9000);
});

test('prompt persists turn bookkeeping before the network call (a killed hook must not lose it)', async () => {
    const h = withCreds(home());
    let fetchSeen;
    let killFetch;
    const seen = new Promise((r) => { fetchSeen = r; });
    // A fetch that never answers while it runs — the window between the call
    // starting and the harness killing us. We settle it by hand afterwards:
    // deterministic, no real-timer dependency.
    const settled = runHook(['prompt', '--harness=kiro'], {
        env: { VALORBRAIN_HOOK_TIMEOUT_MS: '30' },
        home: h,
        payload: { hook_event_name: 'UserPromptSubmit', session_id: 'kill-1', prompt: 'olá' },
        now: T0,
        fetchImpl: () => new Promise((_, reject) => {
            fetchSeen();
            killFetch = () => reject(new Error('killed mid-request'));
        }),
        out: () => {}, err: () => {},
    });
    await seen;
    const key = sessionKey('kiro', { session_id: 'kill-1' }, {});
    const st = JSON.parse(readFileSync(join(h, '.valorbrain', 'state', 'hooks', `${key}.json`), 'utf-8'));
    assert.equal(st.turnStartedAt, T0);
    assert.equal(st.awaiting, false);
    killFetch();
    await settled;
});

test('legacy argv/env tokens take the engine_url step from config.json (v1 migration)', () => {
    const h = home();
    mkdirSync(join(h, '.valorbrain'), { recursive: true });
    writeFileSync(join(h, '.valorbrain', 'config.json'), JSON.stringify({ api_key: 'vbm_cfg', engine_url: 'https://engine.internal:7438/' }));
    assert.deepEqual(
        resolveCredentials({ argv: ['prompt', '--token=vbm_legacy'], env: {}, home: h, harness: 'kiro' }),
        { token: 'vbm_legacy', api: 'https://engine.internal:7438', source: 'argv' },
    );
    assert.deepEqual(
        resolveCredentials({ argv: [], env: { VALORBRAIN_TOKEN: 'vbm_env' }, home: h, harness: 'kiro' }),
        { token: 'vbm_env', api: 'https://engine.internal:7438', source: 'env' },
    );
    // A base saved with THIS token wins over config.json — a base belongs to its token.
    writeCreds(h, { api: 'https://saved.example', token: 'vbm_legacy', harness: 'kiro' });
    assert.equal(resolveCredentials({ argv: ['--token=vbm_legacy'], env: {}, home: h, harness: 'kiro' }).api, 'https://saved.example');
    // A DIFFERENT token never inherits a saved base (falls through to config/default).
    assert.equal(resolveCredentials({ argv: ['--token=vbm_other'], env: {}, home: h, harness: 'kiro' }).api, 'https://engine.internal:7438');
    // No local evidence at all: public default, unchanged.
    assert.equal(resolveCredentials({ argv: ['--token=vbm_new'], env: {}, home: home() }).api, 'https://valorbrain-api.valor.digital');
});

test('credentials are keyed by the canonical harness id (aliases resolve)', () => {
    const h = home();
    writeCreds(h, { api: 'https://api.example', token: 'vbm_gem', harness: 'gemini' });
    assert.equal(readCreds(h, 'gemini-cli').token, 'vbm_gem');
    assert.equal(resolveCredentials({ argv: [], env: {}, home: h, harness: 'gemini-cli' }).token, 'vbm_gem');
    assert.equal(JSON.parse(readFileSync(join(h, '.valorbrain', 'connect.json'), 'utf-8')).harnesses['gemini-cli'].token, 'vbm_gem');
    writeCreds(h, { api: 'https://api.example', token: 'vbm_agy', harness: 'agy' });
    assert.equal(readCreds(h, 'antigravity').token, 'vbm_agy');
    assert.equal(readCreds(h, 'antigravity-cli').token, 'vbm_agy');
    writeCreds(h, { api: 'https://api.example', token: 'vbm_dev', harness: 'devin-cli' });
    assert.equal(readCreds(h, 'devin').token, 'vbm_dev');
});

test('no session id: stop never checkpoints (a directory cannot tell runs from sessions)', async () => {
    const h = withCreds(home());
    const fake = stopApi();
    const p = { hook_event_name: 'stop', assistant_response: 'done', cwd: '/srv/ci-workdir' };
    for (const t of [1, 2, 3, 11, 25]) {
        const r = await run(['stop', '--harness=kiro'], { h, fake, payload: p, now: T0 + t * MIN });
        assert.equal(r.out, '');
    }
    assert.equal(fake.calls.length, 0);
});

test('403 at stop on a current engine is a real "no": no built-in cue', async () => {
    const h = withCreds(home());
    const fake = api({ '/api/v1/hooks/cue': () => new Response('{}', { status: 403 }) });
    const p = { hook_event_name: 'Stop', session_id: 's403' };
    for (const t of [1, 2]) await run(['stop', '--harness=claude-code'], { h, fake, payload: p, now: T0 + t * MIN });
    const r = await run(['stop', '--harness=claude-code'], { h, fake, payload: p, now: T0 + 11 * MIN });
    assert.equal(r.out, '');
});

test('long prompts are truncated to the engine limit before sending', async () => {
    const h = withCreds(home());
    const fake = api({ '/api/v1/hooks/cue': () => ({ context: 'ok', policy: DEFAULT_POLICY }) });
    await run(['prompt', '--harness=claude-code'], { h, fake, payload: { hook_event_name: 'UserPromptSubmit', session_id: 'big', prompt: 'x'.repeat(100_000) } });
    assert.equal(fake.calls[0].body.prompt.length, 8_000);
});

test('antigravity: SessionStart + PreInvocation gates recall to invocation 0, Stop checkpoints on NO_TOOL_CALL and never loops', async () => {
    const h = withCreds(home());
    const fake = api({
        '/api/v1/hooks/cue': (body) => {
            if (body.event === 'stop') return { ok: true, checkpoint: { text: 'SAVE_MEM', version: '1' }, policy: DEFAULT_POLICY };
            return { ok: true, context: `ctx:${body.event}:${body.prompt || ''}`, policy: DEFAULT_POLICY };
        },
    });
    const common = {
        conversationId: 'conv-agy-1',
        rootConversationId: 'conv-agy-1',
        workspacePaths: ['/proj'],
        cwd: '/proj',
        artifactDirectoryPath: '/home/u/.gemini/antigravity-cli/brain/conv-agy-1',
    };

    // 1. SessionStart injects via injectSteps.systemMessage.systemMessage.
    const ss = await run(['session-start', '--harness=antigravity'], {
        h, fake, now: T0,
        payload: { ...common, hookEventName: 'SessionStart', lastUserInput: 'how do we deploy?' },
    });
    assert.equal(ss.code, 0);
    assert.deepEqual(JSON.parse(ss.out), { injectSteps: [{ systemMessage: { systemMessage: 'ctx:session_start:' } }] });
    assert.equal(fake.calls[0].body.session_id, 'conv-agy-1');
    assert.equal(fake.calls[0].body.harness, 'antigravity');

    // 2. PreInvocation invocationNum 0 queries cue once; invocationNum 1 and 2 are silent '{}' with 0 network calls.
    const p0 = await run(['prompt', '--harness=antigravity'], {
        h, fake, now: T0 + 1_000,
        payload: { ...common, hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: 1, lastUserInput: 'how do we deploy?' },
    });
    assert.deepEqual(JSON.parse(p0.out), { injectSteps: [{ systemMessage: { systemMessage: 'ctx:prompt:how do we deploy?' } }] });
    assert.equal(fake.calls.length, 2);
    assert.equal(fake.calls[1].body.prompt, 'how do we deploy?');

    for (const n of [1, 2]) {
        const pn = await run(['prompt', '--harness=antigravity'], {
            h, fake, now: T0 + (n + 1) * 1_000,
            payload: { ...common, hookEventName: 'PreInvocation', invocationNum: n, initialNumSteps: n * 3, lastUserInput: 'how do we deploy?' },
        });
        assert.equal(pn.out, '{}');
    }
    assert.equal(fake.calls.length, 2, 'tool-loop follow-up invocations cost zero requests');

    // 3. Non-normal termination reasons and subagent Stops never count or checkpoint.
    for (const reason of ['USER_CANCELED', 'ERROR', 'MAX_INVOCATIONS']) {
        const bad = await run(['stop', '--harness=antigravity'], {
            h, fake, now: T0 + 2 * MIN,
            payload: { ...common, hookEventName: 'Stop', executionNum: 0, terminationReason: reason, continuationActive: false },
        });
        assert.equal(bad.out, '{}');
    }
    const subStop = await run(['stop', '--harness=antigravity'], {
        h, fake, now: T0 + 15 * MIN,
        payload: { ...common, conversationId: 'sub-1', rootConversationId: 'conv-agy-1', hookEventName: 'Stop', executionNum: 0, terminationReason: 'NO_TOOL_CALL', continuationActive: false },
    });
    assert.equal(subStop.out, '{}');

    // 4. Three genuine NO_TOOL_CALL turns past min_interval trigger a single checkpoint (`decision: continue`).
    const stopOk = { ...common, hookEventName: 'Stop', executionNum: 0, terminationReason: 'NO_TOOL_CALL', continuationActive: false };
    assert.equal((await run(['stop', '--harness=antigravity'], { h, fake, now: T0 + 3 * MIN, payload: stopOk })).out, '{}');
    assert.equal((await run(['stop', '--harness=antigravity'], { h, fake, now: T0 + 6 * MIN, payload: stopOk })).out, '{}');
    const cp = await run(['stop', '--harness=antigravity'], { h, fake, now: T0 + 11 * MIN, payload: stopOk });
    assert.deepEqual(JSON.parse(cp.out), { decision: 'continue', reason: 'SAVE_MEM' });
    const callsBeforeCont = fake.calls.length;

    // 5. During the Stop-hook continuation, PreInvocation (same lastUserInput) skips cue and Stop (continuationActive: true) stays silent.
    const contPre = await run(['prompt', '--harness=antigravity'], {
        h, fake, now: T0 + 11 * MIN + 500,
        payload: { ...common, hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'how do we deploy?' },
    });
    assert.equal(contPre.out, '{}');
    assert.equal(fake.calls.length, callsBeforeCont, 'continuation PreInvocation must not re-query memory');

    const contStop = await run(['stop', '--harness=antigravity'], {
        h, fake, now: T0 + 11 * MIN + 5_000,
        payload: { ...common, hookEventName: 'Stop', executionNum: 1, terminationReason: 'NO_TOOL_CALL', continuationActive: true },
    });
    assert.equal(contStop.out, '{}');

    // 6. A new user prompt runs recall again cleanly.
    const nextTurn = await run(['prompt', '--harness=antigravity'], {
        h, fake, now: T0 + 12 * MIN,
        payload: { ...common, hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'now check staging' },
    });
    assert.deepEqual(JSON.parse(nextTurn.out), { injectSteps: [{ systemMessage: { systemMessage: 'ctx:prompt:now check staging' } }] });
});

test('antigravity: the prompt of the turn is not written to the state file', async () => {
    const h = withCreds(home());
    const fake = api({ '/api/v1/hooks/cue': () => ({ ok: true, context: 'ctx', policy: DEFAULT_POLICY }) });
    const secret = ['Zk9m', 'fake', 'Q2p7'].join('');
    await run(['prompt', '--harness=antigravity'], {
        h, fake, now: T0,
        payload: { conversationId: 'agy-text', hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: `PGPASSWORD=${secret} psql -c 'select 1'` },
    });
    assert.equal(fake.calls.length, 1);
    const dir = join(h, '.valorbrain', 'state', 'hooks');
    const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
    assert.ok(files.length > 0, 'the turn saved its state');
    for (const f of files) {
        const text = readFileSync(join(dir, f), 'utf8');
        assert.deepEqual({ secret: text.includes(secret), prompt: text.includes('psql') }, { secret: false, prompt: false });
    }
});

test('devin: speaks Claude-compatible JSON envelopes with harness=devin', async () => {
    const h = withCreds(home());
    const fake = api({ '/api/v1/hooks/cue': () => ({ ok: true, context: '<vault-context>devin</vault-context>', policy: DEFAULT_POLICY }) });
    const r = await run(['prompt', '--harness=devin'], {
        h, fake, payload: { hook_event_name: 'UserPromptSubmit', session_id: 'dev-1', prompt: 'status?' },
    });
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.out), {
        hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: '<vault-context>devin</vault-context>' },
    });
    assert.equal(fake.calls[0].body.harness, 'devin');
});

// ── multi-harness workspace, engine warnings, project slug & reset_at ───────

test('payloadWorkspace normalizes Antigravity, Cursor, Grok and env project dirs', () => {
    assert.equal(payloadWorkspace({ workspacePaths: ['/ws/agy'] }), '/ws/agy');
    assert.equal(payloadWorkspace({ workspace_roots: ['/ws/cur'] }), '/ws/cur');
    assert.equal(payloadWorkspace({ workspaceRoot: '/ws/grok' }), '/ws/grok');
    assert.equal(payloadWorkspace({ workingDir: '/ws/wd' }), '/ws/wd');
    assert.equal(payloadWorkspace({ cwd: '/ws/cwd', workspacePaths: ['/ws/agy'] }), '/ws/cwd');
    assert.equal(payloadWorkspace({}, { GEMINI_PROJECT_DIR: '/ws/gem' }), '/ws/gem');
    assert.equal(payloadWorkspace({}, { CLAUDE_PROJECT_DIR: '/ws/cc' }), '/ws/cc');
    assert.equal(payloadWorkspace({}, { DEVIN_PROJECT_DIR: '/ws/dev' }), '/ws/dev');
});

test('focusPromptFacts preserves engine ⚠️ warnings, protects referenced facts, and merges existing reference lines', () => {
    const warning = '⚠️ Tension: #abc (2026-12-10) may conflict with active keyed fact ops.storage@2026-11-12 (human) — verify before acting.';
    const extraForeign = '- misc.billing@2026-11-05: Unrelated invoice schedule for another client.';
    const withWarning = [
        '<funnel>', 'Keyed facts:',
        '- atlas.site@2026-11-30: The new site is active.',
        '- ops.storage@2026-11-12: The file server was upgraded on Friday after maintenance.',
        extraForeign,
        warning,
        'Top docs:', '- #abc note.md (note)', '</funnel>',
    ].join('\n');

    const r = focusPromptFacts(withWarning, 'Atlas site', ['atlas']);
    assert.equal(r.references, 1);
    assert.ok(r.context.includes('- ops.storage@2026-11-12:'), 'warning-referenced fact must stay full');
    assert.ok(!r.context.includes('Unrelated invoice schedule'), 'unwarned foreign fact still compacts');
    assert.ok(r.context.includes('Other dated references (keyed_facts_as_of): misc.billing@2026-11-05'));
    assert.ok(r.context.includes(warning), 'warning line must be preserved verbatim');
    assert.ok(r.context.indexOf('Other dated references') < r.context.indexOf(warning));

    // When engine already emitted a compacted reference line, merge cleanly without duplicating it.
    const preCompacted = [
        '<funnel>', 'Keyed facts:',
        '- atlas.site@2026-11-30: The new site is active.',
        extraForeign,
        'Other dated references (keyed_facts_as_of): infra.host01.kernel@2026-11-20',
        'Episodes:', '- x', '</funnel>',
    ].join('\n');
    const merged = focusPromptFacts(preCompacted, 'Atlas site', ['atlas']);
    assert.equal(merged.references, 1);
    assert.equal(merged.context.match(/Other dated references/g)?.length, 1);
    assert.ok(merged.context.includes('Other dated references (keyed_facts_as_of): infra.host01.kernel@2026-11-20, misc.billing@2026-11-05'));
});

test('antigravity: PreInvocation with workspacePaths (no cwd) activates focus, resume harness aliases, and opt-in project slug', async () => {
    const h = withCreds(home());
    const projDir = join(h, 'courtbook');
    mkdirSync(projDir, { recursive: true });
    writeFileSync(join(h, '.valorbrain', 'context-focus.json'), JSON.stringify({
        projects: [{
            root: projDir,
            project: 'CourtBook',
            topics: ['atlas'],
            resume: { topic: 'orion', session: 'rollout-9', harnesses: ['agy'] },
        }],
    }));
    const fake = api({ '/api/v1/hooks/cue': () => ({ ok: true, context: focusFixture, policy: DEFAULT_POLICY }) });

    // 1. PreInvocation sends workspacePaths WITHOUT cwd — focus + opt-in project slug both engage, path never leaks.
    const r = await run(['prompt', '--harness=antigravity'], {
        h, fake,
        payload: {
            hookEventName: 'PreInvocation',
            conversationId: 'agy-conv-1',
            rootConversationId: 'agy-conv-1',
            invocationNum: 0,
            workspacePaths: [projDir],
            lastUserInput: 'Atlas site',
        },
    });
    assert.equal(r.code, 0);
    assert.equal(fake.calls[0].body.project, 'courtbook');
    assert.equal(JSON.stringify(fake.calls).includes(projDir), false, 'local path must never leave the machine');
    const injected = JSON.parse(r.out).injectSteps[0].systemMessage.systemMessage;
    assert.ok(injected.includes('Other dated references (keyed_facts_as_of): ops.storage@2026-11-12'));

    // 2. Resume hint recognizes harness alias ("agy" -> "antigravity") and emits unprefixed task_state call.
    const r2 = await run(['prompt', '--harness=antigravity'], {
        h, fake, now: T0 + MIN,
        payload: {
            hookEventName: 'PreInvocation',
            conversationId: 'agy-conv-1',
            rootConversationId: 'agy-conv-1',
            invocationNum: 0,
            workspacePaths: [projDir],
            lastUserInput: 'Pode continuar Orion',
        },
    });
    const resumed = JSON.parse(r2.out).injectSteps[0].systemMessage.systemMessage;
    assert.match(resumed, /Local resume reference: task_state action="read" session="rollout-9"/);
});

test('opt-in project slug: validates strictly, supports VALORBRAIN_PROJECT and project-only profiles, sends nothing by default', async () => {
    assert.equal(validProjectSlug('CourtBook_1'), 'courtbook_1');
    for (const bad of ['/www/app', '../etc', 'a', 'bad slug', '']) assert.equal(validProjectSlug(bad), '');

    const h = withCreds(home());
    const projDir = join(h, 'only-slug');
    mkdirSync(projDir, { recursive: true });
    writeFileSync(join(h, '.valorbrain', 'context-focus.json'), JSON.stringify({
        projects: [{ root: projDir, project: 'alpha-proj' }],
    }));
    const fake = api({ '/api/v1/hooks/cue': () => ({ ok: true, context: 'ctx', policy: DEFAULT_POLICY }) });

    // Profile with only `project` (no topics) sends validated project slug.
    await run(['prompt', '--harness=claude-code'], {
        h, fake, payload: { hook_event_name: 'UserPromptSubmit', session_id: 'p1', cwd: projDir, prompt: 'status' },
    });
    assert.equal(fake.calls[0].body.project, 'alpha-proj');

    // VALORBRAIN_PROJECT env overrides profile; invalid env value is ignored cleanly.
    await run(['prompt', '--harness=claude-code'], {
        h, fake, env: { VALORBRAIN_PROJECT: 'Beta-Proj' },
        payload: { hook_event_name: 'UserPromptSubmit', session_id: 'p2', cwd: projDir, prompt: 'status' },
    });
    assert.equal(fake.calls[1].body.project, 'beta-proj');

    // No profile and no env -> `project` key omitted entirely (byte-compatible with HOSTED_DATA_SCOPE=1).
    await run(['prompt', '--harness=claude-code'], {
        h, fake, env: { VALORBRAIN_PROJECT: '/invalid/path' },
        payload: { hook_event_name: 'UserPromptSubmit', session_id: 'p3', cwd: h, prompt: 'status' },
    });
    assert.equal('project' in fake.calls[2].body, false);
});

test('server reset_at anchors the next checkpoint window for all harnesses (antigravity, claude-code)', async () => {
    const h = withCreds(home());
    const writeAt = T0 + 7 * MIN;
    let firstStop = true;
    const fake = api({
        '/api/v1/hooks/cue': (body) => {
            if (body.event !== 'stop') return { ok: true, context: '', policy: DEFAULT_POLICY };
            if (firstStop) {
                firstStop = false;
                return { ok: true, checkpoint: null, reset: true, reset_at: writeAt, verdict: { fire: false, why: 'recent_writes' }, policy: DEFAULT_POLICY };
            }
            return { ok: true, checkpoint: { text: 'CUE', version: '2' }, verdict: { fire: true, why: 'due' }, policy: DEFAULT_POLICY };
        },
    });
    const basePayload = {
        conversationId: 'agy-reset-1',
        rootConversationId: 'agy-reset-1',
        hookEventName: 'Stop',
        executionNum: 0,
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
    };

    // Turns 1 & 2 before threshold; Turn 3 at T0+12m hits server -> reset_at = T0+7m.
    for (const m of [1, 2, 12]) {
        assert.equal((await run(['stop', '--harness=antigravity'], { h, fake, payload: basePayload, now: T0 + m * MIN })).out, '{}');
    }
    const key = sessionKey('antigravity', basePayload);
    assert.equal(loadState(h, key, T0 + 12 * MIN).lastCheckpointAt, writeAt);

    // 3 fresh turns; at T0+18m (11m after writeAt, only 6m after T0+12m!) next checkpoint fires promptly!
    assert.equal((await run(['stop', '--harness=antigravity'], { h, fake, payload: basePayload, now: T0 + 13 * MIN })).out, '{}');
    assert.equal((await run(['stop', '--harness=antigravity'], { h, fake, payload: basePayload, now: T0 + 15 * MIN })).out, '{}');
    const due = await run(['stop', '--harness=antigravity'], { h, fake, payload: basePayload, now: T0 + 18 * MIN });
    assert.deepEqual(JSON.parse(due.out), { decision: 'continue', reason: 'CUE' });
    assert.equal(fake.calls.at(-1).body.state.last_checkpoint_at, writeAt);
});

test('claimHeal tracks throttle per harness so an active harness never starves sibling harnesses', async () => {
    const { claimHeal, readHealState, writeHealState } = await import('../hook.mjs');
    const h = home();
    const T0 = Date.parse('2026-12-14T20:00:00Z');

    // First heal by codex creates lastHealByHarness['codex'].
    assert.equal(claimHeal(h, { now: T0, harness: 'codex' }), true);
    // Codex itself is throttled 10 minutes later...
    assert.equal(claimHeal(h, { now: T0 + 10 * MIN, harness: 'codex' }), false);
    // ...but sibling harnesses (kiro, antigravity via alias agy) heal right away instead of starving for 6h!
    assert.equal(claimHeal(h, { now: T0 + 10 * MIN, harness: 'kiro' }), true);
    assert.equal(claimHeal(h, { now: T0 + 10 * MIN, harness: 'agy' }), true);
    assert.equal(claimHeal(h, { now: T0 + 15 * MIN, harness: 'antigravity' }), false);
    assert.equal(claimHeal(h, { now: T0 + 7 * 60 * MIN, harness: 'codex' }), true);

    const state = readHealState(h);
    assert.equal(state.lastHealByHarness.kiro, T0 + 10 * MIN);
    assert.equal(state.lastHealByHarness.antigravity, T0 + 10 * MIN);
    assert.equal(state.lastHealByHarness.codex, T0 + 7 * 60 * MIN);

    // Legacy state file with ONLY lastHealAt (no map) still honors global throttle until map exists.
    const hLegacy = home();
    writeHealState(hLegacy, { lastHealAt: T0 });
    assert.equal(claimHeal(hLegacy, { now: T0 + 5 * MIN, harness: 'codex' }), false);
    assert.equal(claimHeal(hLegacy, { now: T0 + 5 * MIN, harness: 'codex', force: true }), true);
    assert.equal(claimHeal(hLegacy, { now: T0 + 6 * MIN, harness: 'kiro' }), true);
});

test('setProjectFocus binds and clears ~/.valorbrain/context-focus.json without touching existing topics/resume', async () => {
    process.env.VALORBRAIN_CONNECT_NO_MAIN = '1';
    const { parseArgs, setProjectFocus } = await import('../index.mjs');
    const h = home();
    const repo = join(h, 'work', 'courtbook');
    mkdirSync(repo, { recursive: true });

    assert.equal(parseArgs(['--project', 'courtbook']).project, 'courtbook');
    assert.equal(parseArgs(['--project=off']).project, 'off');

    // Rejects invalid slugs / filesystem paths.
    assert.ok(setProjectFocus(h, repo, '/www/courtbook').error);
    assert.ok(setProjectFocus(h, repo, 'a').error);

    // Preserves what an older connect left in `directories` when setting and clearing; the slug goes to projects[] (#967).
    const focusPath = join(h, '.valorbrain', 'context-focus.json');
    mkdirSync(join(h, '.valorbrain'), { recursive: true });
    writeFileSync(focusPath, JSON.stringify({ version: 1, directories: { [repo]: { topics: ['courtbook', 'reservas'] } } }));

    const setRes = setProjectFocus(h, repo, 'CourtBook');
    assert.equal(setRes.ok, true);
    assert.equal(setRes.project, 'courtbook');
    const afterSet = JSON.parse(readFileSync(focusPath, 'utf8'));
    assert.deepEqual(afterSet.directories[setRes.dir], { topics: ['courtbook', 'reservas'] });
    assert.deepEqual(afterSet.projects, [{ root: setRes.dir, project: 'courtbook' }]);

    const clearRes = setProjectFocus(h, repo, 'off');
    assert.equal(clearRes.ok, true);
    assert.equal(clearRes.project, null);
    const afterClear = JSON.parse(readFileSync(focusPath, 'utf8'));
    assert.deepEqual(afterClear.directories[clearRes.dir], { topics: ['courtbook', 'reservas'] });
    assert.deepEqual(afterClear.projects, []);

    // Clearing a project-only entry removes the entry cleanly.
    const repo2 = join(h, 'work', 'solo');
    mkdirSync(repo2, { recursive: true });
    const set2 = setProjectFocus(h, repo2, 'solo-app');
    assert.equal(set2.ok, true);
    const clear2 = setProjectFocus(h, repo2, 'clear');
    assert.equal(clear2.ok, true);
    const afterClear2 = JSON.parse(readFileSync(focusPath, 'utf8'));
    assert.deepEqual(afterClear2.projects, []);
});
