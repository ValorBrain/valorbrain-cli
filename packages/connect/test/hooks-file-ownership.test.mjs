// FB-0493: whether a hooks file is ours or shared is decided by the file and its entries, never by the path above it.
// Until 0.14.0 any path containing "valorbrain" was taken for ours, so with HOME under /home/valorbrain/ (a system user,
// a Hermes profile) or a checkout under .../valorbrain/ the install rewrote the whole ~/.claude/settings.json and the
// person lost `model` and their own hooks. Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.VALORBRAIN_CONNECT_NO_MAIN = '1';
const { planFor, ownsHooksFile, handEdited, managedHash } = await import('../index.mjs');

const base = mkdtempSync(join(tmpdir(), 'vb-own-'));
process.on('exit', () => rmSync(base, { recursive: true, force: true }));
// The same HOME under four paths: one that never named the project, and three that do.
const HOMES = {
    plain: join(base, 'plain'),
    'tmp/valorbrain-x': join(base, 'valorbrain-x'),
    'home/valorbrain': join(base, 'home', 'valorbrain'),
    'Users/ValorBrain (case)': join(base, 'Users', 'ValorBrain'),
};
for (const h of Object.values(HOMES)) mkdirSync(h, { recursive: true });

const OURS = (event) => ({ hooks: [{ type: 'command', command: `npx -y @valorbrain/connect hook ${event} --harness=claude-code`, timeout: 10 }] });
const MANIFEST = {
    harness: 'claude-code',
    artifacts: [{
        kind: 'hooks', path: '~/.claude/settings.json', label: 'lifecycle hooks', strategy: 'write',
        contents: JSON.stringify({ hooks: { SessionStart: [OURS('session-start')], Stop: [OURS('stop')], SubagentStart: [OURS('subagent-start')] } }),
    }],
};
const ARTIFACT = MANIFEST.artifacts[0];

// What a person has in a settings.json: their model, a permission, hooks of their own on events we also use, a tool
// that only shares the word "hook", and an older hook of ours.
const USER_SESSION = { hooks: [{ type: 'command', command: '/usr/local/bin/pr-fila-valorbrain.py' }] };
const USER_SUBAGENT = { hooks: [{ type: 'command', command: 'my-tool hook subagent-start' }] };
const USER_PRETOOL = { matcher: 'Bash', hooks: [{ type: 'command', command: 'rtk hook claude' }] };
const SETTINGS = JSON.stringify({
    model: 'opus',
    permissions: { allow: ['Bash(ls)'] },
    hooks: { SessionStart: [USER_SESSION], SubagentStart: [USER_SUBAGENT], PreToolUse: [USER_PRETOOL], Stop: [OURS('stop')] },
}, null, 2);

const commands = (cfg, event) => (cfg.hooks[event] ?? []).flatMap((g) => g.hooks.map((h) => h.command));
const ours = (cmds) => cmds.filter((c) => c.includes('@valorbrain/connect'));

function install(home, existing, remove = false) {
    const path = join(home, '.claude', 'settings.json');
    if (existing !== null) {
        mkdirSync(join(home, '.claude'), { recursive: true });
        writeFileSync(path, existing);
    }
    return { path, change: planFor(MANIFEST, 'vbm_t', home, remove)[0] };
}

test('the install keeps the person\'s model, permissions and hooks, wherever HOME is', () => {
    const afters = {};
    for (const [label, home] of Object.entries(HOMES)) {
        const { change } = install(home, SETTINGS);
        assert.equal(change.error, undefined, label);
        const cfg = JSON.parse(change.after);
        assert.equal(cfg.model, 'opus', `${label}: model kept`);
        assert.deepEqual(cfg.permissions, { allow: ['Bash(ls)'] }, `${label}: permissions kept`);
        assert.deepEqual(cfg.hooks.PreToolUse, [USER_PRETOOL], `${label}: an event we do not use is untouched`);
        // The person's own hooks stay, ours are written once per event, the older hook of ours is replaced, not doubled.
        assert.ok(commands(cfg, 'SessionStart').includes('/usr/local/bin/pr-fila-valorbrain.py'), `${label}: their SessionStart hook named after the project kept`);
        assert.ok(commands(cfg, 'SubagentStart').includes('my-tool hook subagent-start'), `${label}: their SubagentStart kept`);
        for (const event of ['SessionStart', 'Stop', 'SubagentStart']) {
            assert.equal(ours(commands(cfg, event)).length, 1, `${label}: one hook of ours on ${event}`);
        }
        afters[label] = change.after;
    }
    // The path above the file changes nothing: the result is the same text everywhere.
    for (const [label, after] of Object.entries(afters)) assert.equal(after, afters.plain, `${label} equals the plain home`);
});

test('the install on a fresh HOME writes ours alone, wherever HOME is', () => {
    for (const [label, home] of Object.entries(HOMES)) {
        const { change } = install(join(home, 'fresh'), null);
        const cfg = JSON.parse(change.after);
        assert.deepEqual(Object.keys(cfg), ['hooks'], label);
        assert.equal(ours(commands(cfg, 'Stop')).length, 1, label);
    }
});

test('--remove takes only our entries out, wherever HOME is', () => {
    for (const [label, home] of Object.entries(HOMES)) {
        const { change } = install(home, SETTINGS, true);
        const cfg = JSON.parse(change.after);
        assert.equal(cfg.model, 'opus', label);
        assert.deepEqual(cfg.hooks.SessionStart, [USER_SESSION], `${label}: their hook stays`);
        assert.deepEqual(cfg.hooks.SubagentStart, [USER_SUBAGENT], label);
        assert.equal(cfg.hooks.Stop, undefined, `${label}: our Stop is gone`);
        assert.equal(ours(Object.values(cfg.hooks).flatMap((g) => g.flatMap((x) => x.hooks.map((h) => h.command)))).length, 0, label);
    }
});

test('a hand edit is judged on our entries only, wherever HOME is', () => {
    for (const [label, home] of Object.entries(HOMES)) {
        const path = join(home, '.claude', 'settings.json');
        const { change } = install(home, SETTINGS);
        const written = { [path]: managedHash(ARTIFACT, path, change.after) };
        // The person adds a hook of their own and changes `model`: not an edit of what we manage.
        const cfg = JSON.parse(change.after);
        cfg.model = 'sonnet';
        cfg.hooks.PostToolUse = [{ hooks: [{ type: 'command', command: '/home/me/lint.sh' }] }];
        assert.equal(handEdited({ artifact: ARTIFACT, path, before: JSON.stringify(cfg, null, 2), changed: true }, written), false, `${label}: their edits are not ours`);
        // Control: an edit of our own entry still counts.
        cfg.hooks.Stop = [{ hooks: [{ type: 'command', command: 'npx -y @valorbrain/connect hook stop --harness=claude-code --edited', timeout: 10 }] }];
        assert.equal(handEdited({ artifact: ARTIFACT, path, before: JSON.stringify(cfg, null, 2), changed: true }, written), true, `${label}: an edit of our entry is detected`);
    }
});

test('a file that is only ours (Kiro, Grok valorbrain.json) is still written whole and deleted whole, under any HOME', () => {
    const KIRO = JSON.stringify({
        version: 'v1',
        hooks: [{ name: 'valorbrain-stop', trigger: 'Stop', action: { type: 'command', command: 'npx -y @valorbrain/connect hook stop --harness=kiro' } }],
    });
    const manifest = { harness: 'kiro', artifacts: [{ kind: 'hooks', path: '~/.kiro/hooks/valorbrain.json', label: 'hooks', strategy: 'write', contents: KIRO }] };
    for (const [label, home] of Object.entries(HOMES)) {
        const written = planFor(manifest, 'vbm_t', home, false)[0];
        assert.equal(written.after, KIRO, `${label}: written as rendered`);
        mkdirSync(join(home, '.kiro', 'hooks'), { recursive: true });
        writeFileSync(join(home, '.kiro', 'hooks', 'valorbrain.json'), KIRO);
        const removed = planFor(manifest, 'vbm_t', home, true)[0];
        assert.equal(removed.after, null, `${label}: deleted`);
    }
});

test('ownsHooksFile: the file name and its entries decide, never the directories above', () => {
    const ONLY_OURS = JSON.stringify({ hooks: { Stop: [OURS('stop')] } });
    const SELF_HOSTED = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: '/usr/local/libexec/valorbrain-hook-env hook stop' }] }] } });
    const SHARED = JSON.stringify({ hooks: { Stop: [OURS('stop'), { hooks: [{ type: 'command', command: '/home/me/notify.sh' }] }] } });
    const rows = [
        ['/home/valorbrain/.claude/settings.json', null, false],
        ['/opt/valorbrain/.claude/settings.json', SETTINGS, false],
        ['C:\\Users\\valorbrain\\.cursor\\hooks.json', SETTINGS, false],
        ['/home/me/.kiro/hooks/valorbrain.json', null, true],
        ['/home/me/.grok/hooks/valorbrain.json', ONLY_OURS, true],
        ['/home/me/.kiro/hooks/VALORBRAIN.JSON', SELF_HOSTED, true],
        ['/home/me/.kiro/hooks/valorbrain.json', JSON.stringify({ version: 'v1', hooks: [{ name: 'x', action: { command: 'mine.sh' } }] }), true],
        ['/home/me/.kiro/hooks/valorbrain.json', 'not json {', true],
        // A file by our name that the person put their own hook in is shared: it is merged, not replaced.
        ['/home/me/.grok/hooks/valorbrain.json', SHARED, false],
    ];
    for (const [path, raw, want] of rows) assert.equal(ownsHooksFile(path, raw), want, `${path} ${raw === null ? '(absent)' : raw.slice(0, 40)}`);
});
