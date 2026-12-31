// `--remove` took the token out of the config and left it whole in the
// `.valorbrain-bak` copy next to it, in every harness. What stays on disk after
// --remove is the person's own file, without the token: in the copy this run
// writes, and in the ones older runs, the heal and the other kiro mode left.
// Install and heal backups stay exact copies (self-hosted-migration, mcp-repair).
// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SIGNED_ENV, signedManifestHeaders } from './signed-stub.mjs';

process.env.VALORBRAIN_CONNECT_NO_MAIN = '1';
const { repairInstalledTomlMcp } = await import('../index.mjs');
// CI runs this suite with no dependencies installed; connect cannot edit YAML without this one.
const hasYaml = await import('yaml').then(() => true, () => false);

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'index.mjs');
const homes = [];
function home() {
    const h = mkdtempSync(join(tmpdir(), 'vb-connect-rm-'));
    homes.push(h);
    return h;
}
process.on('exit', () => { for (const h of homes) rmSync(h, { recursive: true, force: true }); });

const OLD = 'vbm_OldToken-1_a';
const NEW = 'vbm_NewToken-2_b';
const REDACTED = 'vbm_<YOUR_TOKEN>';
const MCP = 'https://mcp.example/mcp';
const AUTH = `Bearer ${REDACTED}`;
const jsonServer = (extra = {}) => JSON.stringify({ mcpServers: { valorbrain: { ...extra, url: MCP, headers: { Authorization: AUTH } } } }, null, 2) + '\n';
const mineJson = JSON.stringify({ mine: 'keep me', mcpServers: { other: { url: 'https://x' } } }, null, 2) + '\n';
const mineToml = '# keep me\n[mcp_servers.other]\nurl = "https://x"\n';

/** Per harness: where the engine puts the MCP entry, its shape, and a config the person already had. */
const HARNESSES = {
    'claude-code': { path: '.claude.json', mcp: jsonServer({ type: 'http' }), mine: mineJson, hooks: '.claude/settings.json' },
    kiro: { path: '.kiro/settings/mcp.json', mcp: jsonServer(), mine: mineJson },
    opencode: { path: '.config/opencode/opencode.json', mcp: JSON.stringify({ mcp: { valorbrain: { type: 'remote', url: MCP, headers: { Authorization: AUTH } } } }), mine: JSON.stringify({ mine: 'keep me' }) },
    codex: { path: '.codex/config.toml', mcp: `[mcp_servers.valorbrain]\nurl = "${MCP}"\nhttp_headers = { "Authorization" = "${AUTH}" }\n`, mine: mineToml },
    grok: { path: '.grok/config.toml', mcp: `[mcp_servers.valorbrain]\nurl = "${MCP}"\nheaders = { "Authorization" = "${AUTH}" }\n`, mine: mineToml },
    // The MCP entry and the hooks share one file: two changes, one backup.
    'gemini-cli': { path: '.gemini/settings.json', mcp: jsonServer(), mine: mineJson, hooks: '.gemini/settings.json' },
    antigravity: { path: '.gemini/config/mcp_config.json', mcp: jsonServer(), mine: mineJson },
    cursor: { path: '.cursor/mcp.json', mcp: jsonServer(), mine: mineJson },
    devin: { path: '.config/devin/mcp_config.json', mcp: jsonServer({ transport: 'http' }), mine: mineJson },
    omp: { path: '.omp/agent/.mcp.json', mcp: jsonServer(), mine: mineJson },
    hermes: {
        path: '.hermes/config.yaml',
        mcp: `mcp_servers:\n  valorbrain:\n    url: ${MCP}\n    headers:\n      Authorization: ${AUTH}\nenv:\n  VALORBRAIN_API_TOKEN: ${REDACTED}\nmemory:\n  provider: valorbrain\n`,
        mine: '# keep me\nmcp_servers:\n  other:\n    url: https://x\n',
    },
};

function manifest(harness) {
    const { path, mcp, hooks } = HARNESSES[harness];
    return {
        name: harness, harness, contract_version: '9', hooks_available: Boolean(hooks), hook_protocol: 2, mcp_url: MCP, notes: [],
        artifacts: [
            { kind: 'mcp', path: `~/${path}`, label: 'MCP server entry (hosted)', strategy: 'write', best_effort: false, contents: mcp },
            ...(hooks ? [{
                kind: 'hooks', path: `~/${hooks}`, label: 'lifecycle hooks', strategy: 'write', best_effort: false,
                contents: JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: `npx -y @valorbrain/connect@0.9.0 hook stop --harness=${harness}` }] }] } }),
            }] : []),
        ],
    };
}

async function withEngine(run) {
    const server = createServer((req, res) => {
        const u = new URL(req.url, 'http://stub');
        req.resume();
        req.on('end', () => {
            const body = JSON.stringify(u.pathname === '/setup/artifacts' ? manifest(u.searchParams.get('agent')) : { ok: true });
            res.writeHead(200, { 'content-type': 'application/json', ...signedManifestHeaders(body) });
            res.end(body);
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    const cli = (h, args, cwd = h) => new Promise((resolve) => {
        const env = { PATH: process.env.PATH, HOME: h, USERPROFILE: h, NO_COLOR: '1', VALORBRAIN_API_URL: url, VALORBRAIN_APP_URL: 'https://app.example', VALORBRAIN_HOOK_CLIENT: 'npx', ...SIGNED_ENV };
        const child = execFile(process.execPath, [CLI, ...args], { env, cwd, timeout: 30_000 }, (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr }));
        child.stdin.end('');
    });
    try {
        await run(cli);
    } finally {
        server.close();
    }
}

function put(h, rel, contents, mode = 0o600) {
    const p = join(h, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, contents);
    chmodSync(p, mode);
    return p;
}
const get = (h, rel) => readFileSync(join(h, rel), 'utf-8');
/** Every file under `dir` (links not followed) that holds a real token. */
const holdingToken = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath ?? e.path, e.name))
    .filter((p) => /vbm_[A-Za-z0-9]/.test(readFileSync(p, 'utf-8')));

for (const harness of Object.keys(HARNESSES)) {
    test(`${harness}: after --remove no file holds a token, and the backup keeps the rest of the config`, { skip: harness === 'hermes' && !hasYaml && 'needs the yaml package' }, () => withEngine(async (cli) => {
        const h = home();
        const { path, mine } = HARNESSES[harness];
        put(h, path, mine);
        // Two installs: the second one's backup holds the first token, not the one in the config.
        for (const token of [OLD, NEW]) {
            const r = await cli(h, ['--token', token, '--harness', harness]);
            assert.equal(r.code, 0, r.stdout + r.stderr);
        }
        assert.match(get(h, path), new RegExp(NEW));
        assert.match(get(h, `${path}.valorbrain-bak`), new RegExp(OLD));

        const r = await cli(h, ['--remove', '--harness', harness]);
        assert.equal(r.code, 0, r.stdout + r.stderr);
        assert.deepEqual(holdingToken(h), []);
        assert.match(get(h, path), /keep me/);
        const bak = get(h, `${path}.valorbrain-bak`);
        assert.match(bak, /keep me/);
        assert.ok(bak.includes(AUTH), 'the entry is still there, with the placeholder where the token was');
        assert.equal(statSync(join(h, `${path}.valorbrain-bak`)).mode & 0o777, 0o600);
    }));
}

test('a machine an older connect already removed: --remove again cleans the copy it left; --dry-run only says so', () => withEngine(async (cli) => {
    const h = home();
    put(h, '.claude.json', mineJson);
    const left = JSON.stringify({ mine: 'keep me', mcpServers: { valorbrain: { url: MCP, headers: { Authorization: `Bearer ${OLD}` } } } }, null, 2);
    const bak = put(h, '.claude.json.valorbrain-bak', left, 0o644);

    const dry = await cli(h, ['--remove', '--dry-run', '--harness', 'claude-code']);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /→ take the token out of the backup copy\n\s+\S+\.claude\.json\.valorbrain-bak/);
    assert.equal(readFileSync(bak, 'utf-8'), left);

    const r = await cli(h, ['--remove', '--harness', 'claude-code']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /✓ take the token out of the backup copy\n\s+\S+\.claude\.json\.valorbrain-bak/);
    assert.equal(readFileSync(bak, 'utf-8'), left.replace(OLD, REDACTED), 'only the token changed');
    assert.equal(statSync(bak).mode & 0o777, 0o600);
    assert.equal(get(h, '.claude.json'), mineJson);
    assert.doesNotMatch(r.stdout + r.stderr, new RegExp(OLD));

    const again = await cli(h, ['--remove', '--harness', 'claude-code']);
    assert.doesNotMatch(again.stdout, /take the token out/);
}));

test('a copy holding two tokens loses both', () => withEngine(async (cli) => {
    const h = home();
    put(h, '.cursor/mcp.json', mineJson);
    // An entry signed in twice: the old token stayed in a second server the person kept by hand.
    const left = JSON.stringify({ mcpServers: { valorbrain: { url: MCP, headers: { Authorization: `Bearer ${NEW}` } }, spare: { url: MCP, headers: { Authorization: `Bearer ${OLD}` } } } }, null, 2);
    const bak = put(h, '.cursor/mcp.json.valorbrain-bak', left);
    const r = await cli(h, ['--remove', '--harness', 'cursor']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(readFileSync(bak, 'utf-8'), left.replace(NEW, REDACTED).replace(OLD, REDACTED));
}));

test('a config that is not valid JSON: --remove names the file that still holds the token, and cleans its copy', () => withEngine(async (cli) => {
    // Gemini: the MCP entry and the hooks share the file, so the plan fails twice on it.
    for (const harness of ['cursor', 'gemini-cli']) {
        const h = home();
        const { path } = HARNESSES[harness];
        const broken = `// my servers\n${JSON.stringify({ mcpServers: { valorbrain: { url: MCP, headers: { Authorization: `Bearer ${NEW}` } } } }, null, 2)}\n`;
        const config = put(h, path, broken);
        const bak = put(h, `${path}.valorbrain-bak`, `Bearer ${OLD}\n`);

        const r = await cli(h, ['--remove', '--harness', harness]);
        assert.equal(r.code, 1);
        assert.equal(readFileSync(config, 'utf-8'), broken, 'never rewritten');
        assert.equal(r.stdout.split(`the token is still in ${config}`).length - 1, 1, r.stdout);
        assert.equal(readFileSync(bak, 'utf-8'), `Bearer ${REDACTED}\n`);
        assert.doesNotMatch(r.stdout + r.stderr, new RegExp(`${OLD}|${NEW}`));
    }

    // Broken, but with no token in it: nothing to say about one.
    const h = home();
    put(h, '.cursor/mcp.json', '{ trailing, }');
    const r = await cli(h, ['--remove', '--harness', 'cursor']);
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.stdout, /the token is still in/);
}));

test('--remove creates no file that was not there', () => withEngine(async (cli) => {
    for (const harness of Object.keys(HARNESSES)) {
        const h = home();
        const r = await cli(h, ['--remove', '--harness', harness]);
        assert.equal(r.code, 0, r.stdout + r.stderr);
        assert.doesNotMatch(r.stdout, /create/);
        for (const rel of [HARNESSES[harness].path, HARNESSES[harness].hooks].filter(Boolean)) assert.equal(existsSync(join(h, rel)), false, `${harness}: ${rel}`);
    }
}));

test('--remove --no-backup writes no copy and still cleans the ones already there', () => withEngine(async (cli) => {
    const h = home();
    put(h, '.cursor/mcp.json', mineJson);
    for (const token of [OLD, NEW]) await cli(h, ['--token', token, '--harness', 'cursor']);
    const before = get(h, '.cursor/mcp.json.valorbrain-bak');
    const r = await cli(h, ['--remove', '--no-backup', '--harness', 'cursor']);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(holdingToken(h), []);
    assert.equal(get(h, '.cursor/mcp.json.valorbrain-bak'), before.replace(OLD, REDACTED));
}));

test('a symlinked config: the copy the heal left beside the real file is cleaned too, and the link stays', () => withEngine(async (cli) => {
    const h = home();
    const broken = `# keep me\n[mcp_servers.valorbrain]\nurl = "${MCP}"\nbearer_token = "${OLD}"\n`;
    put(h, 'dotfiles/codex.toml', broken);
    mkdirSync(join(h, '.codex'), { recursive: true });
    symlinkSync(join(h, 'dotfiles', 'codex.toml'), join(h, '.codex', 'config.toml'));
    assert.equal(repairInstalledTomlMcp(h).length, 1);
    assert.equal(get(h, 'dotfiles/codex.toml.valorbrain-bak'), broken, 'the heal keeps an exact copy');

    const r = await cli(h, ['--remove', '--harness', 'codex']);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(holdingToken(h), []);
    assert.ok(lstatSync(join(h, '.codex', 'config.toml')).isSymbolicLink());
    assert.match(get(h, 'dotfiles/codex.toml.valorbrain-bak'), /keep me/);
}));

test('kiro: copies of the hook files of both modes are cleaned, in $HOME and in the project', () => withEngine(async (cli) => {
    const h = home();
    const project = join(h, 'work', 'app');
    const v1 = JSON.stringify({ version: 'v1', hooks: [{ action: { command: `npx -y @valorbrain/connect hook stop --token=${OLD}` } }] });
    for (const root of ['', 'work/app/']) for (const kind of ['agents', 'hooks']) put(h, `${root}.kiro/${kind}/valorbrain.json.valorbrain-bak`, v1);
    // Somebody else's copy, on a path connect never writes.
    const other = put(h, '.kiro/hooks/mine.json.valorbrain-bak', v1);
    const r = await cli(h, ['--remove', '--harness', 'kiro'], project);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(holdingToken(h), [other]);
}));

test('a copy that cannot be cleaned is an error, not a silent leftover', { skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'needs a user the file mode stops' }, () => withEngine(async (cli) => {
    const h = home();
    put(h, '.cursor/mcp.json', mineJson);
    put(h, '.cursor/mcp.json.valorbrain-bak', `Bearer ${OLD}`);
    chmodSync(join(h, '.cursor'), 0o500);
    try {
        const r = await cli(h, ['--remove', '--harness', 'cursor']);
        assert.equal(r.code, 1);
        assert.match(r.stdout, /✗ the token is still in the backup copy/);
    } finally {
        chmodSync(join(h, '.cursor'), 0o700);
    }
}));

test('--remove says the token still works and where to revoke it; an install and a dry run do not', () => withEngine(async (cli) => {
    const h = home();
    const said = /still works.*https:\/\/app\.example\/settings\/mcp-tokens/s;
    assert.doesNotMatch((await cli(h, ['--token', NEW, '--harness', 'cursor'])).stdout, said);
    assert.doesNotMatch((await cli(h, ['--remove', '--dry-run', '--harness', 'cursor'])).stdout, said);
    assert.match((await cli(h, ['--remove', '--harness', 'cursor'])).stdout, said);
    assert.equal(existsSync(join(h, '.valorbrain', 'connect.json')), false);
}));
