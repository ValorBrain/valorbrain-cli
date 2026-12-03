// FB-0427: the SubagentStart hook. A subagent starts with a clean context; the engine answers a short block of
// fixed size (POST /api/v1/hooks/cue, event `subagent_start`) and this client prints it the way each harness reads
// it. Fail-open: a failure prints nothing and exits 0. Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.VALORBRAIN_CONNECT_NO_MAIN = '1';
import { normalizeEvent, renderContext, requestTimeoutMs, runHook, writeCreds } from '../hook.mjs';
const { fetchManifest, planFor } = await import('../index.mjs');

const homes = [];
function home() {
    const h = mkdtempSync(join(tmpdir(), 'vb-connect-subagent-'));
    homes.push(h);
    return h;
}
process.on('exit', () => { for (const h of homes) rmSync(h, { recursive: true, force: true }); });

const BLOCK = [
    '[valorbrain] Context for this subagent — fixed size, not a recall; nothing else was injected into it.',
    '### session connect-hook (as of 2026-12-02)',
    '- goal: Entregar o hook SubagentStart do connect',
    '- origin: last write by claude-code 12min ago with this same credential — verify live state before acting.',
    'Record by name, not in free text: `task_state` action="ledger_checkpoint" session="connect-hook" …',
].join('\n');

/** A fake API: records calls, answers the cue with `answer`. */
function api(answer) {
    const calls = [];
    const fetchImpl = async (url, init) => {
        calls.push({ path: new URL(url).pathname, body: init?.body ? JSON.parse(init.body) : null, headers: init?.headers || {} });
        const r = await answer(calls.length);
        return r instanceof Response ? r : Response.json(r);
    };
    return { calls, fetchImpl };
}
const ok = () => api(() => ({ ok: true, event: 'subagent_start', llm: false, context: BLOCK, checkpoint: null }));

function withCreds(h, harness) {
    writeCreds(h, { api: 'https://api.example', token: 'vbm_secret', harness });
    return h;
}
async function run(harness, payload, { fake, h = withCreds(home(), harness), env = {} } = {}) {
    const out = [];
    const err = [];
    const code = await runHook(['subagent-start', `--harness=${harness}`], {
        env, home: h, payload, now: Date.parse('2026-12-02T12:00:00Z'), fetchImpl: fake.fetchImpl,
        out: (s) => out.push(s), err: (s) => err.push(s),
    });
    return { code, out: out.join('\n'), err, h };
}
const CLAUDE = { session_id: 'parent-1', hook_event_name: 'SubagentStart', agent_id: 'agent-abc', agent_type: 'Explore', cwd: '/w' };
const CODEX = { session_id: 'parent-2', hook_event_name: 'SubagentStart', agent_id: 'agent-xyz', agent_type: 'worker', turn_id: 't1', permission_mode: 'default' };

// ── protocol ───────────────────────────────────────────────────────────────

test('the hook name maps to the cue event the engine knows', () => {
    assert.equal(normalizeEvent('subagent-start'), 'subagent_start');
    assert.equal(normalizeEvent('session-start'), 'session_start');
    assert.equal(normalizeEvent('stop'), 'stop');
});

test('claude: POST /api/v1/hooks/cue subagent_start with the PARENT session, agent_id and agent_type; token only in the header', async () => {
    const fake = ok();
    const r = await run('claude-code', CLAUDE, { fake });
    assert.equal(r.code, 0);
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0].path, '/api/v1/hooks/cue');
    assert.deepEqual(fake.calls[0].body, { harness: 'claude-code', session_id: 'parent-1', event: 'subagent_start', agent_id: 'agent-abc', agent_type: 'Explore' });
    assert.equal(fake.calls[0].headers.Authorization ?? fake.calls[0].headers.authorization, 'Bearer vbm_secret');
    assert.ok(!JSON.stringify(fake.calls[0].body).includes('vbm_secret'));
});

test('codex: the same request, with the harness it is', async () => {
    const fake = ok();
    await run('codex', CODEX, { fake });
    assert.deepEqual(fake.calls[0].body, { harness: 'codex', session_id: 'parent-2', event: 'subagent_start', agent_id: 'agent-xyz', agent_type: 'worker' });
});

test('absent fields stay absent (no agent_id, no agent_type); a missing session id is null', async () => {
    const fake = ok();
    await run('claude-code', { hook_event_name: 'SubagentStart' }, { fake });
    assert.deepEqual(fake.calls[0].body, { harness: 'claude-code', session_id: null, event: 'subagent_start' });
});

// ── output per harness ─────────────────────────────────────────────────────

test('claude prints hookSpecificOutput.additionalContext named SubagentStart, whatever the payload says', async () => {
    const r = await run('claude-code', CLAUDE, { fake: ok() });
    assert.deepEqual(JSON.parse(r.out), { hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: BLOCK } });
    assert.equal(JSON.parse(renderContext('claude', 'subagent_start', BLOCK, { hook_event_name: 'SessionStart' })).hookSpecificOutput.hookEventName, 'SubagentStart');
});

test('codex prints the block as plain text on stdout, not JSON', async () => {
    const r = await run('codex', CODEX, { fake: ok() });
    assert.equal(r.out, BLOCK);
    assert.equal(renderContext('codex', 'subagent_start', BLOCK, CODEX), BLOCK);
});

test('nothing to say prints nothing, for both harnesses', () => {
    for (const dialect of ['claude', 'codex']) {
        assert.equal(renderContext(dialect, 'subagent_start', '', {}), '');
        assert.equal(renderContext(dialect, 'subagent_start', '  \n ', {}), '');
        assert.equal(renderContext(dialect, 'subagent_start', undefined, {}), '');
    }
});

test('the other harnesses cannot take context from a subagent start: no request, no output (never "{}" as text)', async () => {
    for (const harness of ['cursor', 'gemini-cli', 'kiro', 'grok', 'opencode']) {
        const fake = ok();
        const r = await run(harness, { session_id: 's', agent_type: 'x' }, { fake });
        assert.equal(r.code, 0, harness);
        assert.equal(fake.calls.length, 0, harness);
        assert.equal(r.out, '', harness);
    }
    for (const dialect of ['cursor', 'gemini', 'kiro', 'grok', 'text']) assert.equal(renderContext(dialect, 'subagent_start', BLOCK, {}), '');
});

// ── fail-open ──────────────────────────────────────────────────────────────

test('network failure, timeout and server errors: exit 0 with no context, one stderr line', async () => {
    const cases = [
        ['network', () => { throw new TypeError('fetch failed'); }, /fetch failed/],
        ['timeout', () => { throw Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' }); }, /timed out/],
        ['500', () => new Response('boom', { status: 500 }), /HTTP 500/],
        ['an older engine that does not know the event (400)', () => new Response(JSON.stringify({ error: "unknown event 'subagent_start'" }), { status: 400 }), /HTTP 400/],
        ['404', () => new Response('not found', { status: 404 }), /HTTP 404/],
    ];
    for (const harness of ['claude-code', 'codex']) {
        for (const [name, answer, line] of cases) {
            const r = await run(harness, harness === 'codex' ? CODEX : CLAUDE, { fake: api(answer) });
            assert.equal(r.code, 0, `${harness} ${name}`);
            assert.equal(r.out, '', `${harness} ${name}`);
            assert.equal(r.err.length, 1, `${harness} ${name}`);
            assert.match(r.err[0], line, `${harness} ${name}`);
        }
    }
});

test('a body without a context string, or a non-JSON 200, prints nothing', async () => {
    assert.equal((await run('claude-code', CLAUDE, { fake: api(() => ({ ok: true })) })).out, '');
    assert.equal((await run('codex', CODEX, { fake: api(() => ({ ok: true, context: 42 })) })).out, '');
    assert.equal((await run('codex', CODEX, { fake: api(() => new Response('<html>', { status: 200 })) })).out, '');
});

test('no credentials: no request, no context, exit 0', async () => {
    const fake = ok();
    const out = [];
    const code = await runHook(['subagent-start', '--harness=claude-code'], {
        env: {}, home: home(), payload: CLAUDE, fetchImpl: fake.fetchImpl, out: (s) => out.push(s), err: () => {},
    });
    assert.equal(code, 0);
    assert.equal(fake.calls.length, 0);
    assert.deepEqual(out, []);
});

test('an engine known to lack the cue (cached 404) costs no request', async () => {
    const h = withCreds(home(), 'claude-code');
    const failing = api(() => new Response('', { status: 404 }));
    // the prompt path learns "no cue" and remembers it
    const out = [];
    await runHook(['prompt', '--harness=claude-code'], {
        env: {}, home: h, payload: { session_id: 's', hook_event_name: 'UserPromptSubmit', prompt: 'oi, tudo bem?' }, now: Date.parse('2026-12-02T12:00:00Z'),
        fetchImpl: failing.fetchImpl, out: (s) => out.push(s), err: () => {},
    });
    const fake = ok();
    const r = await run('claude-code', CLAUDE, { fake, h });
    assert.equal(fake.calls.length, 0);
    assert.equal(r.out, '');
});

test('the request uses the context budget, which fits the 10 s the manifest gives the hook', () => {
    assert.equal(requestTimeoutMs('subagent_start', {}), 4000);
    assert.equal(requestTimeoutMs('subagent_start', { VALORBRAIN_HOOK_TIMEOUT_MS: '1500' }), 1500);
});

test('stateless: a subagent start leaves no session state, lock or dedupe record behind', async () => {
    const h = withCreds(home(), 'claude-code');
    const before = readdirSync(join(h, '.valorbrain')).sort();
    await run('claude-code', CLAUDE, { fake: ok(), h });
    await run('claude-code', CLAUDE, { fake: ok(), h });
    assert.deepEqual(readdirSync(join(h, '.valorbrain')).sort(), before);
    assert.ok(!existsSync(join(h, '.valorbrain', 'state')));
});

// ── manifest: this client declares it serves the event ─────────────────────

test('the manifest request declares subagent=1 next to hooks=2, with and without the launcher', async () => {
    const urls = [];
    const real = globalThis.fetch;
    globalThis.fetch = async (url) => { urls.push(String(url)); return new Response('x', { status: 500 }); };
    try {
        await assert.rejects(fetchManifest('https://api.example/', 'claude-code'));
        await assert.rejects(fetchManifest('https://api.example', 'codex', { launcher: true }));
    } finally {
        globalThis.fetch = real;
    }
    assert.deepEqual(urls, [
        'https://api.example/setup/artifacts?agent=claude-code&hooks=2&subagent=1',
        'https://api.example/setup/artifacts?agent=codex&hooks=2&client=launcher&subagent=1',
    ]);
});

test('a manifest with SubagentStart installs beside the user\'s own hook on Claude Code and Codex', () => {
    for (const [harness, dir, file] of [['claude-code', '.claude', 'settings.json'], ['codex', '.codex', 'hooks.json']]) {
        const h = home();
        mkdirSync(join(h, dir), { recursive: true });
        writeFileSync(join(h, dir, file), JSON.stringify({ hooks: { SubagentStart: [{ matcher: 'Explore', hooks: [{ type: 'command', command: 'mine.sh' }] }] } }));
        const manifest = {
            artifacts: [{
                kind: 'hooks', path: `~/${dir}/${file}`, label: 'lifecycle hooks', strategy: 'write',
                contents: JSON.stringify({ hooks: { SubagentStart: [{ matcher: '', hooks: [{ type: 'command', command: `npx -y @valorbrain/connect hook subagent-start --harness=${harness}`, timeout: 10 }] }] } }),
            }],
        };
        const after = JSON.parse(planFor(manifest, 'vbm_real', h, false)[0].after);
        assert.equal(after.hooks.SubagentStart.length, 2, harness);
        assert.equal(after.hooks.SubagentStart[0].hooks[0].command, 'mine.sh', harness);
        assert.match(after.hooks.SubagentStart[1].hooks[0].command, /hook subagent-start/, harness);
    }
});

// ── the real process: stdin payload, stdout, exit code ─────────────────────

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const HOOK = fileURLToPath(new URL('../hook.mjs', import.meta.url));

function spawnHook(harness, payload, { h, env = {} }) {
    return new Promise((resolve) => {
        const t0 = Date.now();
        const child = spawn(process.execPath, [HOOK, 'hook', 'subagent-start', `--harness=${harness}`], {
            env: { PATH: process.env.PATH, HOME: h, ...env },
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('close', (code) => resolve({ code, stdout, stderr, ms: Date.now() - t0 }));
        child.stdin.end(JSON.stringify(payload));
    });
}
async function listen(handler) {
    const server = createServer(handler);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

test('process: Claude Code gets the JSON on stdout and Codex the plain text, both exit 0', async () => {
    const seen = [];
    const srv = await listen((req, res) => {
        let body = '';
        req.on('data', (d) => { body += d; });
        req.on('end', () => {
            // the client's own background traffic (heal, pin hints) is not what this test is about
            if (req.url !== '/api/v1/hooks/cue') { res.statusCode = 404; res.end(); return; }
            seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ ok: true, event: 'subagent_start', llm: false, context: BLOCK, checkpoint: null }));
        });
    });
    try {
        for (const [harness, payload] of [['claude-code', CLAUDE], ['codex', CODEX]]) {
            const h = home();
            writeCreds(h, { api: srv.url, token: 'vbm_secret', harness });
            const r = await spawnHook(harness, payload, { h });
            assert.equal(r.code, 0, harness);
            if (harness === 'claude-code') assert.deepEqual(JSON.parse(r.stdout), { hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: BLOCK } });
            else assert.equal(r.stdout.trimEnd(), BLOCK);
        }
        assert.deepEqual(seen.map((s) => [s.url, s.auth, s.body.event, s.body.session_id]), [
            ['/api/v1/hooks/cue', 'Bearer vbm_secret', 'subagent_start', 'parent-1'],
            ['/api/v1/hooks/cue', 'Bearer vbm_secret', 'subagent_start', 'parent-2'],
        ]);
    } finally {
        await srv.close();
    }
});

test('process: an engine that never answers, and one that is down, cost the subagent a bounded wait and no context', async () => {
    const hang = await listen(() => { /* never answers */ });
    try {
        const h = home();
        writeCreds(h, { api: hang.url, token: 'vbm_secret', harness: 'claude-code' });
        const r = await spawnHook('claude-code', CLAUDE, { h, env: { VALORBRAIN_HOOK_TIMEOUT_MS: '400' } });
        assert.equal(r.code, 0);
        assert.equal(r.stdout, '');
        assert.ok(r.ms < 4000, `took ${r.ms} ms`);
    } finally {
        await hang.close();
    }
    const dead = await listen(() => {});
    const deadUrl = dead.url;
    await dead.close();
    const h2 = home();
    writeCreds(h2, { api: deadUrl, token: 'vbm_secret', harness: 'codex' });
    const r2 = await spawnHook('codex', CODEX, { h: h2 });
    assert.equal(r2.code, 0);
    assert.equal(r2.stdout, '');
});
