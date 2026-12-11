// A hook run by a program it was not installed for (FB-0542): Devin CLI reads
// Claude Code's settings.json and runs its hooks, which then told the engine
// that a Claude Code session was running. Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DEFAULT_POLICY, hostHarness, ownHooksInstalled, runHook, setPrivacy, writeCreds } from '../hook.mjs';

const T0 = Date.parse('2026-12-11T12:00:00Z');
const MIN = 60_000;
const homes = [];
process.on('exit', () => { for (const h of homes) rmSync(h, { recursive: true, force: true }); });

// As `ps` showed them on 11/12/2026 (Devin CLI 3000.17.16), nearest first, and what the hook's environment had.
const DEVIN_ANCESTORS = [
    '/root/.local/share/devin/cli/_versions/3000.17.16/bin/devin acp --process-model=in-process',
    'devin', '/usr/bin/zsh', '/root/.local/bin/herdr server', 'herdr', '-bash',
];
const DEVIN_ENV = { DEVIN_PROJECT_DIR: '/www/app', CLAUDE_PROJECT_DIR: '/www/app', DEVIN_TRACEPARENT: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' };
const LAUNCHER = 'node /home/ana/.valorbrain/bin/connect/launcher.mjs hook prompt --harness=claude-code';

function home(harnesses = ['claude-code']) {
    const h = mkdtempSync(join(tmpdir(), 'vb-host-harness-'));
    homes.push(h);
    for (const harness of harnesses) writeCreds(h, { api: 'https://api.example', token: `vbm_${harness}`, harness });
    return h;
}
const installId = (h, harness) => JSON.parse(readFileSync(join(h, '.valorbrain', 'connect.json'), 'utf-8')).harnesses[harness].install_id;

/** Devin with ValorBrain hooks of its own, as the installer writes them. */
function devinOwnHooks(h) {
    mkdirSync(join(h, '.config', 'devin'), { recursive: true });
    writeFileSync(join(h, '.config', 'devin', 'config.json'), JSON.stringify({
        hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node "/home/ana/.valorbrain/bin/connect/launcher.mjs" hook prompt --harness=devin' }] }] },
    }));
}

/** One hook through runHook: the requests it made, what it printed, how many times it ran `ps`, what it spawned. */
async function hook(argv, { h = home(), payload = {}, env = {}, ancestors, now = T0 } = {}) {
    const seen = { calls: [], out: [], ps: 0, spawned: [] };
    await runHook(argv, {
        env, home: h, payload, now, ancestors,
        fetchImpl: async (url, init) => {
            const path = new URL(url).pathname;
            const body = init?.body ? JSON.parse(init.body) : null;
            seen.calls.push({ path, body, headers: init?.headers || {} });
            return Response.json(body?.event === 'stop'
                ? { ok: true, checkpoint: { text: 'CUE', version: '1' }, policy: DEFAULT_POLICY }
                : { ok: true, context: 'ctx', policy: DEFAULT_POLICY });
        },
        spawnSyncImpl: () => { seen.ps++; return { stdout: '' }; },
        spawnImpl: (cmd, args) => { seen.spawned.push([cmd, ...args]); return { on() {}, unref() {} }; },
        self: '/x/hook.mjs',
        out: (s) => seen.out.push(s), err: () => {},
    });
    return seen;
}
const prompt = (harness, opts = {}) => hook(['prompt', `--harness=${harness}`], { ...opts, payload: { hook_event_name: 'UserPromptSubmit', session_id: 's-1', prompt: 'how do we deploy?', ...opts.payload } });

test('a Claude Code hook that Devin runs tells the engine it is Devin, and keeps the install to itself', async () => {
    const h = home();
    const { calls, out } = await prompt('claude-code', { h, env: DEVIN_ENV, ancestors: DEVIN_ANCESTORS });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers['x-valorbrain-harness'], 'devin');
    assert.equal(calls[0].body.harness, 'devin');
    // The credential is the one of the install; its install id names Claude Code's files and does not travel as Devin's.
    assert.equal(calls[0].headers.authorization ?? calls[0].headers.Authorization, 'Bearer vbm_claude-code');
    assert.match(installId(h, 'claude-code'), /^[0-9a-f]{32}$/);
    assert.equal(calls[0].headers['x-valorbrain-install'], undefined);
    // Devin speaks Claude Code's hook protocol: the answer is the one Claude Code's hook gives.
    assert.equal(JSON.parse(out[0]).hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.match(JSON.parse(out[0]).hookSpecificOutput.additionalContext, /ctx/);
});

test('our own launcher and a shell between the hook and Devin change nothing', async () => {
    for (const wrappers of [[LAUNCHER], [`sh -c ${LAUNCHER}`], [LAUNCHER, `sh -c ${LAUNCHER}`], ['env FOO=1 node x', 'bash -lc run']]) {
        const { calls } = await prompt('claude-code', { env: DEVIN_ENV, ancestors: [...wrappers, ...DEVIN_ANCESTORS] });
        assert.equal(calls[0].headers['x-valorbrain-harness'], 'devin', wrappers.join(' | '));
    }
});

test('without Devin\'s variable the hook is what it was installed as, and never pays for a `ps`', async () => {
    const seen = await prompt('claude-code', { env: { CLAUDE_PROJECT_DIR: '/www/app' } });
    assert.equal(seen.calls[0].headers['x-valorbrain-harness'], 'claude-code');
    assert.equal(seen.calls[0].headers['x-valorbrain-install'], installId(homes.at(-1), 'claude-code'));
    assert.equal(seen.ps, 0);
});

test('the nearest program decides: Claude Code started inside a Devin session is Claude Code', async () => {
    const nested = ['claude --resume 59f572ed', 'bash', ...DEVIN_ANCESTORS];
    const { calls } = await prompt('claude-code', { env: DEVIN_ENV, ancestors: nested });
    assert.equal(calls[0].headers['x-valorbrain-harness'], 'claude-code');
    assert.equal(calls[0].body.harness, 'claude-code');

    assert.equal(hostHarness('claude-code', DEVIN_ENV, () => DEVIN_ANCESTORS), 'devin');
    assert.equal(hostHarness('claude-code', DEVIN_ENV, () => nested), '');
    assert.equal(hostHarness('claude-code', DEVIN_ENV, () => ['node /opt/gemini', ...DEVIN_ANCESTORS]), '', 'another program written in node is not our launcher');
    assert.equal(hostHarness('claude-code', DEVIN_ENV, () => ['/usr/bin/zsh', '-bash']), '', 'the variable alone is not Devin');
    assert.equal(hostHarness('claude-code', DEVIN_ENV, () => []), '', 'no ancestors to read (Windows, ps failed)');
    assert.equal(hostHarness('claude-code', { DEVIN_PROJECT_DIR: '  ' }, () => DEVIN_ANCESTORS), '');
    assert.equal(hostHarness('devin', DEVIN_ENV, () => { throw new Error('a Devin hook asks nobody'); }), '');
});

test('when Devin has ValorBrain hooks of its own, the imported copy stays quiet and Devin\'s answers', async () => {
    const h = home(['claude-code', 'devin']);
    assert.equal(ownHooksInstalled(h, 'devin'), false);
    devinOwnHooks(h);
    assert.equal(ownHooksInstalled(h, 'devin'), true);

    const imported = await prompt('claude-code', { h, env: DEVIN_ENV, ancestors: DEVIN_ANCESTORS });
    assert.deepEqual(imported.calls, [], 'no second request for the same prompt');
    assert.deepEqual(imported.out, [], 'and no second context');
    const importedStop = await hook(['stop', '--harness=claude-code'], { h, env: DEVIN_ENV, ancestors: DEVIN_ANCESTORS, payload: { hook_event_name: 'Stop', session_id: 's-1', stop_hook_active: false } });
    assert.deepEqual(importedStop.calls, []);
    for (const line of importedStop.out) assert.doesNotMatch(line, /"decision"\s*:\s*"block"/);

    const own = await prompt('devin', { h, env: DEVIN_ENV, ancestors: DEVIN_ANCESTORS });
    assert.equal(own.calls.length, 1);
    assert.equal(own.calls[0].headers['x-valorbrain-harness'], 'devin');
    assert.equal(own.calls[0].headers['x-valorbrain-install'], installId(h, 'devin'));
    assert.equal(own.ps, 0);

    // Outside Devin, Claude Code's hook is untouched by what Devin has installed.
    const claude = await prompt('claude-code', { h, env: { CLAUDE_PROJECT_DIR: '/www/app' } });
    assert.equal(claude.calls[0].headers['x-valorbrain-harness'], 'claude-code');
});

test('a transcript is not uploaded under the opt-in of another harness', async () => {
    const stops = async (env, ancestors) => {
        const h = home();
        setPrivacy(h, 'claude-code', { send_transcript: true });
        const transcript = join(h, 'session-1.jsonl');
        writeFileSync(transcript, '{"type":"user","message":{"role":"user","content":"hi"}}\n');
        const spawned = [];
        for (let i = 0; i < 4; i++) {
            appendFileSync(transcript, '{"type":"assistant","message":{"role":"assistant","content":"ok"}}\n');
            const seen = await hook(['stop', '--harness=claude-code'], {
                h, ancestors, now: T0 + i * MIN, env: { VALORBRAIN_CHECKPOINT: 'off', ...env },
                payload: { hook_event_name: 'Stop', session_id: 'sess-1', transcript_path: transcript, cwd: '/work/proj', stop_hook_active: false },
            });
            spawned.push(...seen.spawned);
        }
        return spawned.filter((s) => s.includes('transcript-upload'));
    };
    assert.equal((await stops({}, undefined)).length, 1, 'Claude Code itself: uploaded once it is due');
    assert.deepEqual(await stops(DEVIN_ENV, DEVIN_ANCESTORS), []);
});
