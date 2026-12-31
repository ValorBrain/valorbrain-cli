// FB-0605: a new install wires /mcp?profile=team (the short list) with rules that name
// only those; an entry already on disk keeps its address on every re-run,
// --relogin, upgrade and heal; --profile switches it. Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SIGNED_ENV, signedManifestHeaders } from './signed-stub.mjs';

process.env.VALORBRAIN_CONNECT_NO_MAIN = '1';
const { installedMcpProfile, managedHash, mcpEntryUrl, mcpUrlProfile } = await import('../index.mjs');
const { fallbackCue } = await import('../hook.mjs');

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'index.mjs');
const homes = [];
function home() {
    const h = mkdtempSync(join(tmpdir(), 'vb-connect-profile-'));
    homes.push(h);
    mkdirSync(join(h, '.claude'), { recursive: true });
    return h;
}
process.on('exit', () => { for (const h of homes) rmSync(h, { recursive: true, force: true }); });

const FULL = 'https://mcp.example/mcp';
const TEAM = 'https://mcp.example/mcp?profile=team';
const HOOK = 'npx -y @valorbrain/connect@0.9.0 hook';
const block = (v, team, extra = '') => `<!-- valorbrain:begin -->\n${team ? 'Reading: memory_prepare, memory_retrieve.' : 'Declare with memory_used; report with feedback.'}${extra}\n<!-- valorbrain-contract: v${v} harness: claude-code${team ? ' profile: team' : ''} -->\n<!-- valorbrain:end -->\n`;
const hookEntry = (name) => [{ matcher: '', hooks: [{ type: 'command', command: `${HOOK} ${name} --harness=claude-code`, timeout: 10 }] }];

/** The engine's manifest: `team` only when asked (a pre-0.17 engine, `profiles: false`, never answers it). */
function manifest(v, team, extra) {
    return {
        name: 'Claude Code', harness: 'claude-code', contract_version: String(v), hooks_available: true, hook_protocol: 2,
        mcp_url: team ? TEAM : FULL, ...(team ? { profile: 'team' } : {}), notes: [],
        artifacts: [
            { kind: 'mcp', path: '~/.claude.json', label: 'MCP server entry (hosted)', strategy: 'write', best_effort: false,
                contents: JSON.stringify({ mcpServers: { valorbrain: { type: 'http', url: team ? TEAM : FULL, headers: { Authorization: 'Bearer vbm_<YOUR_TOKEN>' } } } }, null, 2) + '\n' },
            { kind: 'rules', path: '~/.claude/CLAUDE.md', label: 'agent instructions (managed block)', strategy: 'merge', best_effort: false, contents: block(v, team, extra) },
            { kind: 'hooks', path: '~/.claude/settings.json', label: 'lifecycle hooks', strategy: 'write', best_effort: false,
                contents: JSON.stringify({ hooks: { SessionStart: hookEntry('session-start'), Stop: hookEntry('stop') } }, null, 2) + '\n' },
        ],
    };
}

/** Engine + app (device login for --relogin), recording the profile each manifest request asked for. */
function stub({ profiles = true } = {}) {
    const state = { version: 9, extra: '', asked: [], round: 0, polls: 0 };
    const server = createServer((req, res) => {
        const u = new URL(req.url, 'http://stub');
        req.resume();
        req.on('end', () => {
            const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
            if (u.pathname === '/setup/artifacts') {
                state.asked.push(u.searchParams.get('profile'));
                const body = JSON.stringify(manifest(state.version, profiles && u.searchParams.get('profile') === 'team', state.extra));
                res.writeHead(200, { 'content-type': 'application/json', ...signedManifestHeaders(body) });
                return res.end(body);
            }
            if (u.pathname === '/api/v1/cli/device/code') {
                state.round++;
                state.polls = 0;
                return send(200, { device_code: 'dev', user_code: 'WXYZ-2345', verification_uri: 'http://stub/l', verification_uri_complete: 'http://stub/l?c=1', expires_in: 900, interval: 1 });
            }
            if (u.pathname === '/api/v1/cli/device/token') {
                if (++state.polls < 2) return send(400, { error: 'authorization_pending' });
                return send(200, { access_token: `vbm_person${state.round}`, tokens: { 'claude-code': `vbm_person${state.round}` }, tenant_id: 't1', valorbrain_url: `http://127.0.0.1:${server.address().port}` });
            }
            send(200, u.pathname === '/api/v1/hooks/cue' ? { context: '' } : { ok: true });
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, state, url: `http://127.0.0.1:${server.address().port}` })));
}

function cli(h, url, args) {
    const env = { PATH: process.env.PATH, HOME: h, USERPROFILE: h, NO_COLOR: '1', VALORBRAIN_API_URL: url, VALORBRAIN_APP_URL: url, VALORBRAIN_HEAL_INTERVAL_MS: '1', VALORBRAIN_HOOK_CLIENT: 'npx', ...SIGNED_ENV };
    return new Promise((resolve) => {
        const child = execFile(process.execPath, [CLI, ...args], { env, timeout: 30_000 }, (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr }));
        child.stdin.end('');
    });
}
const install = (h, url, extra = []) => cli(h, url, ['--token', 'vbm_test', '--harness', 'claude-code', ...extra]);
const entry = (h) => JSON.parse(readFileSync(join(h, '.claude.json'), 'utf-8')).mcpServers?.valorbrain;
const rules = (h) => readFileSync(join(h, '.claude', 'CLAUDE.md'), 'utf-8');

/** An install made by connect ≤ 0.16: the bare /mcp and the full rules. */
function oldInstall(h) {
    writeFileSync(join(h, '.claude.json'), JSON.stringify({ mcpServers: { other: { url: 'https://x' }, valorbrain: { type: 'http', url: FULL, headers: { Authorization: 'Bearer vbm_test' } } } }, null, 2));
    writeFileSync(join(h, '.claude', 'CLAUDE.md'), `# mine\n\n${block(9, false)}`);
}

test('a new install wires the team address with the team rules; --status says so; --remove takes both out', async () => {
    const { server, state, url } = await stub();
    const h = home();
    try {
        const r = await install(h, url);
        assert.equal(r.code, 0, r.stderr);
        assert.equal(entry(h).url, TEAM);
        assert.match(rules(h), /profile: team/);
        assert.doesNotMatch(rules(h), /memory_used|feedback/);
        assert.match(r.stdout, /tools team \(the short list of \/mcp\?profile=team, which runs every tool\) — new install/);
        assert.deepEqual(state.asked, ['team']);

        const status = await cli(h, url, ['--status', '--harness', 'claude-code']);
        assert.match(status.stdout, /registered \(team: short list, runs every tool\)/);

        const removed = await cli(h, url, ['--token', 'vbm_test', '--harness', 'claude-code', '--remove']);
        assert.equal(removed.code, 0, removed.stderr);
        assert.equal(entry(h), undefined);
        // The block was the whole file: the file goes with it.
        assert.equal(existsSync(join(h, '.claude', 'CLAUDE.md')), false);
    } finally {
        server.close();
    }
});

test('an entry on /mcp stays on /mcp, with the full rules, on re-run, upgrade and --relogin', async () => {
    const { server, state, url } = await stub();
    const h = home();
    try {
        oldInstall(h);
        const rerun = await install(h, url);
        assert.equal(rerun.code, 0, rerun.stderr);
        assert.equal(entry(h).url, FULL);
        assert.match(rules(h), /memory_used/);
        assert.match(rerun.stdout, /tools full \(every tool of \/mcp\) — kept from the entry already there/);

        state.version = 10; // a contract the engine raised since
        const upgrade = await install(h, url);
        assert.equal(upgrade.code, 0, upgrade.stderr);
        assert.equal(entry(h).url, FULL);
        assert.match(rules(h), /contract: v10 harness: claude-code -->/);

        const relogin = await cli(h, url, ['--harness', 'claude-code', '--relogin', '--no-browser']);
        assert.equal(relogin.code, 0, relogin.stderr);
        assert.equal(entry(h).headers.Authorization, 'Bearer vbm_person1');
        assert.equal(entry(h).url, FULL);
        assert.doesNotMatch(rules(h), /profile: team/);
        // The person's other server is never touched.
        assert.deepEqual(JSON.parse(readFileSync(join(h, '.claude.json'), 'utf-8')).mcpServers.other, { url: 'https://x' });
    } finally {
        server.close();
    }
});

test('an entry on the team address stays there on re-run and heal; --profile switches both ways', async () => {
    const { server, state, url } = await stub();
    const h = home();
    try {
        assert.equal((await install(h, url)).code, 0);
        assert.equal((await install(h, url)).code, 0);
        assert.equal(entry(h).url, TEAM);

        // The heal rewrites rules on a new contract: beside a team entry, the team rules.
        state.version = 10;
        state.asked = [];
        await cli(h, url, ['heal', '--harness=claude-code']);
        assert.ok(state.asked.includes('team'), `heal asked for ${JSON.stringify(state.asked)}`);
        assert.match(rules(h), /contract: v10 harness: claude-code profile: team/);
        assert.equal(entry(h).url, TEAM);

        const full = await install(h, url, ['--profile', 'full']);
        assert.equal(full.code, 0, full.stderr);
        assert.equal(entry(h).url, FULL);
        assert.match(rules(h), /memory_used/);
        assert.match(full.stdout, /switched from team/);

        assert.equal((await install(h, url, ['--profile=team'])).code, 0);
        assert.equal(entry(h).url, TEAM);
        assert.doesNotMatch(rules(h), /memory_used/);
    } finally {
        server.close();
    }
});

/** What a connect that knows no profiles (≤ 0.16) leaves beside a team entry: the full rules of the current contract, on its record. */
function fullRulesBesideTeam(h) {
    const path = join(h, '.claude', 'CLAUDE.md');
    writeFileSync(path, `# mine\n\n${block(9, false)}`);
    const statePath = join(h, '.valorbrain', 'connect-state.json');
    const saved = JSON.parse(readFileSync(statePath, 'utf-8'));
    saved.written[path] = managedHash({ kind: 'rules', strategy: 'merge' }, path, rules(h));
    writeFileSync(statePath, JSON.stringify(saved));
}
const heal = (h, url) => cli(h, url, ['heal', '--harness=claude-code']);

test('#966: full rules of the current contract beside a team entry: the heal puts the team rules back', async () => {
    const { server, url } = await stub();
    const h = home();
    try {
        assert.equal((await install(h, url)).code, 0);
        fullRulesBesideTeam(h);
        const entryBefore = readFileSync(join(h, '.claude.json'), 'utf-8');
        const settings = readFileSync(join(h, '.claude', 'settings.json'), 'utf-8');

        const r = await heal(h, url);
        assert.equal(rules(h), `# mine\n\n${block(9, true)}`, 'the team rules, and what the person wrote around them');
        assert.match(r.stderr, /regras do perfil team/);
        assert.equal(readFileSync(join(h, '.claude.json'), 'utf-8'), entryBefore);
        assert.equal(readFileSync(join(h, '.claude', 'settings.json'), 'utf-8'), settings);

        const again = await heal(h, url);
        assert.doesNotMatch(again.stderr, /regras do perfil/);
    } finally {
        server.close();
    }
});

test('#966: rules already of the profile of the entry are not rewritten, whatever else the engine changed in the text', async () => {
    const { server, state, url } = await stub();
    try {
        for (const profile of ['full', 'team']) {
            const h = home();
            state.extra = '';
            assert.equal((await install(h, url, ['--profile', profile])).code, 0);
            const before = rules(h);
            assert.equal(/profile: team/.test(before), profile === 'team');
            // A wording change with the same contract number reaches a machine on the next contract or re-run, not on a heal.
            state.extra = ' Reworded.';
            const r = await heal(h, url);
            assert.equal(rules(h), before);
            assert.doesNotMatch(r.stderr, /regras|contrato/);
        }
    } finally {
        server.close();
    }
});

test('#966: full rules edited by hand beside a team entry stay as the person left them', async () => {
    const { server, url } = await stub();
    const h = home();
    try {
        assert.equal((await install(h, url)).code, 0);
        fullRulesBesideTeam(h);
        const edited = rules(h).replace('report with feedback.', 'report with feedback. And always in Portuguese.');
        writeFileSync(join(h, '.claude', 'CLAUDE.md'), edited);
        const r = await heal(h, url);
        assert.equal(rules(h), edited);
        assert.match(r.stderr, /CLAUDE\.md: edited by hand/);
    } finally {
        server.close();
    }
});

test('#966: rules are not switched on a guess: an engine without profiles, an unreadable config, no entry at all', async () => {
    const modern = await stub();
    const old = await stub({ profiles: false });
    try {
        const cases = [
            // Team entry, team rules, an engine that answers only the full manifest.
            { url: old.url, before: () => {} },
            { url: modern.url, before: (h) => writeFileSync(join(h, '.claude.json'), '{ trailing, }') },
            { url: modern.url, before: (h) => writeFileSync(join(h, '.claude.json'), JSON.stringify({ mcpServers: {} })) },
        ];
        for (const [i, c] of cases.entries()) {
            const h = home();
            assert.equal((await install(h, modern.url)).code, 0);
            c.before(h);
            const before = rules(h);
            assert.match(before, /profile: team/);
            await heal(h, c.url);
            assert.equal(rules(h), before, `case ${i}`);
        }
    } finally {
        modern.server.close();
        old.server.close();
    }
});

test('--profile full on a new install wires /mcp; a bad value stops before anything is written', async () => {
    const { server, state, url } = await stub();
    const h = home();
    try {
        const bad = await install(h, url, ['--profile', 'all']);
        assert.equal(bad.code, 2);
        assert.match(bad.stderr, /--profile takes team or full/);
        assert.equal(existsSync(join(h, '.claude.json')), false);

        const r = await install(h, url, ['--profile', 'full']);
        assert.equal(r.code, 0, r.stderr);
        assert.equal(entry(h).url, FULL);
        assert.deepEqual(state.asked, [null]); // the full manifest is the one every connect asked for before
    } finally {
        server.close();
    }
});

test('an engine that predates profiles answers the full manifest, which is installed whole and said', async () => {
    const { server, url } = await stub({ profiles: false });
    const h = home();
    try {
        const r = await install(h, url);
        assert.equal(r.code, 0, r.stderr);
        assert.equal(entry(h).url, FULL);
        assert.match(rules(h), /memory_used/);
        assert.match(r.stdout, /this engine serves only the full set/);
    } finally {
        server.close();
    }
});

test('a config that exists but cannot be parsed is an install of unknown address: full rules, and it says so', async () => {
    const { server, state, url } = await stub();
    const h = home();
    try {
        // A comment, as OpenCode and others accept in their JSON: the entry inside may well be on /mcp.
        const raw = `// my servers\n${JSON.stringify({ mcpServers: { valorbrain: { type: 'http', url: FULL, headers: { Authorization: 'Bearer vbm_test' } } } }, null, 2)}\n`;
        writeFileSync(join(h, '.claude.json'), raw);
        writeFileSync(join(h, '.claude', 'CLAUDE.md'), block(9, false));
        const r = await install(h, url);
        assert.match(r.stdout, /tools full \(every tool of \/mcp\) — the address on disk could not be read/);
        assert.match(r.stdout, /\.claude\.json is not valid JSON .*cannot be read, so the full instructions were kept.*--profile team \(or full\)/);
        assert.doesNotMatch(rules(h), /profile: team/);
        assert.match(rules(h), /memory_used/);
        assert.equal(readFileSync(join(h, '.claude.json'), 'utf-8'), raw); // never overwritten
        assert.deepEqual(state.asked, ['team', null]); // the full manifest is the one installed

        const status = await cli(h, url, ['--status', '--harness', 'claude-code']);
        assert.match(status.stdout, /tools unknown: the file cannot be parsed/);
    } finally {
        server.close();
    }
});

test('the client fallback checkpoint names memory_used only as conditional and record_lesson not at all', () => {
    const cue = fallbackCue('mcp__valorbrain__');
    assert.doesNotMatch(cue, /record_lesson/);
    for (const line of cue.split('\n').filter((l) => l.includes('memory_used'))) assert.match(line, /if you have/);
});

test('the entry URL is read from every config shape connect writes', () => {
    assert.equal(mcpUrlProfile(TEAM), 'team');
    assert.equal(mcpUrlProfile(FULL), 'full');
    assert.equal(mcpUrlProfile(''), 'full');
    assert.equal(mcpEntryUrl('/h/.gemini/settings.json', JSON.stringify({ mcpServers: { valorbrain: { httpUrl: TEAM } } })), TEAM);
    assert.equal(mcpEntryUrl('/h/.config/opencode/opencode.json', JSON.stringify({ mcp: { valorbrain: { type: 'remote', url: TEAM } } })), TEAM);
    assert.equal(mcpEntryUrl('/h/.gemini/config/mcp_config.json', JSON.stringify({ mcpServers: { valorbrain: { serverUrl: FULL } } })), FULL);
    assert.equal(mcpEntryUrl('/h/.claude.json', JSON.stringify({ mcpServers: { valorbrain: { command: '/bin/valorbrain', args: ['mcp'] } } })), '');
    assert.equal(mcpEntryUrl('/h/.claude.json', JSON.stringify({ mcpServers: { other: { url: TEAM } } })), null);
    assert.equal(mcpEntryUrl('/h/.codex/config.toml', `[mcp_servers.other]\nurl = "${FULL}"\n\n[mcp_servers.valorbrain]\nurl = "${TEAM}"\nhttp_headers = { "Authorization" = "Bearer vbm_x" }\n`), TEAM);
    assert.equal(mcpEntryUrl('/h/.codex/config.toml', `[mcp_servers.other]\nurl = "${TEAM}"\n`), null);
    assert.equal(mcpEntryUrl('/h/.hermes/config.yaml', `mcp_servers:\n  valorbrain:\n    url: ${FULL}\n    timeout: 180\n`), FULL);
    assert.throws(() => mcpEntryUrl('/h/.claude.json', '{ "mcpServers": { , } }'), /not valid JSON/);

    const h = home();
    const m = manifest(9, false);
    assert.deepEqual(installedMcpProfile(m, h, h), { profile: null });
    writeFileSync(join(h, '.claude.json'), JSON.stringify({ mcpServers: { valorbrain: { url: TEAM } } }));
    assert.deepEqual(installedMcpProfile(m, h, h), { profile: 'team' });
    writeFileSync(join(h, '.claude.json'), '{ trailing, }');
    assert.equal(installedMcpProfile(m, h, h).profile, 'unknown');
});
