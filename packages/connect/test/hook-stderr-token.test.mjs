// Review of valorbrain-cli#52 (BAIXO-1, BAIXO-2). A token with a control character in the middle makes fetch throw
// `Headers.append: "Bearer <token>" is an invalid header value`, and the hook wrote that message to stderr in full.
// Nothing on stderr carries the credential, whatever the failure, in session-start, prompt and subagent-start.
// And the engine's subagent block, which may reach us with half a surrogate pair, is printed well formed.
// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.VALORBRAIN_CONNECT_NO_MAIN = '1';
import { redactToken, renderContext, runHook, writeCreds } from '../hook.mjs';

const homes = [];
function home() {
    const h = mkdtempSync(join(tmpdir(), 'vb-connect-stderr-token-'));
    homes.push(h);
    return h;
}
process.on('exit', () => { for (const h of homes) rmSync(h, { recursive: true, force: true }); });

const HOOKS = [
    ['session-start', { session_id: 's-1', hook_event_name: 'SessionStart', source: 'startup' }],
    ['prompt', { session_id: 's-1', hook_event_name: 'UserPromptSubmit', prompt: 'como esta o deploy do motor?' }],
    ['subagent-start', { session_id: 's-1', hook_event_name: 'SubagentStart', agent_id: 'a-1', agent_type: 'Explore' }],
];
// two halves long enough to be taken for a secret, split by the character fetch refuses
const FIRST = 'vbm_SECRETFIRSTHALF';
const SECOND = 'SECRETSECONDHALF9';
const TOKENS = [`${FIRST}\n${SECOND}`, `${FIRST}\u0000${SECOND}`, `${FIRST}\r\n${SECOND}`];

async function stderrOf(hook, payload, token, fetchImpl) {
    const h = home();
    writeCreds(h, { api: 'http://127.0.0.1:9', token, harness: 'claude-code' });
    const err = [];
    const code = await runHook([hook, '--harness=claude-code'], {
        env: {}, home: h, payload, now: Date.parse('2026-12-02T12:00:00Z'),
        ...(fetchImpl ? { fetchImpl } : {}),
        out: () => {}, err: (s) => err.push(s),
    });
    assert.equal(code, 0);
    return err.join('\n');
}
const leaks = (text, token) => [token, FIRST, SECOND].filter((secret) => text.includes(secret));

test('a malformed token, through the real fetch: the failure line is there and the credential is not', async () => {
    for (const [hook, payload] of HOOKS) {
        for (const token of TOKENS) {
            const text = await stderrOf(hook, payload, token);
            assert.ok(text.length > 0, `${hook}: the failure is still reported`);
            assert.deepEqual(leaks(text, token), [], `${hook}: ${JSON.stringify(token)} on stderr: ${JSON.stringify(text)}`);
        }
    }
});

test('an error that quotes the credential, whole or in part, is redacted too', async () => {
    const token = TOKENS[0];
    const echoes = [
        (t) => `Authorization: Bearer ${t}`,
        (t) => `invalid value "${t.split('\n')[1]}"`,
        (t) => `could not send ${t.split('\n')[0]} and then ${t.split('\n')[1]}`,
    ];
    for (const [hook, payload] of HOOKS) {
        for (const echo of echoes) {
            const text = await stderrOf(hook, payload, token, async () => { throw new TypeError(echo(token)); });
            assert.ok(text.includes('<token>'), `${hook}: ${JSON.stringify(text)}`);
            assert.deepEqual(leaks(text, token), [], `${hook}: ${JSON.stringify(text)}`);
        }
    }
});

test('an ordinary failure line is untouched', async () => {
    for (const [hook, payload] of HOOKS) {
        const text = await stderrOf(hook, payload, 'vbm_wellformedtoken', async () => { throw new TypeError('fetch failed'); });
        assert.match(text, /fetch failed/, hook);
        assert.ok(!text.includes('<token>'), hook);
    }
    assert.equal(redactToken('HTTP 500', 'vbm_wellformedtoken'), 'HTTP 500');
    assert.equal(redactToken('HTTP 500', ''), 'HTTP 500');
    assert.equal(redactToken('HTTP 500', undefined), 'HTTP 500');
    // a short piece would eat ordinary words
    assert.equal(redactToken('the key is fine', 'key\nabc'), 'the key is fine');
});

// BAIXO-2: the engine's block, cut in the middle of an emoji, prints well formed.
const WELL_FORMED = typeof ''.toWellFormed === 'function';
test('a block with half a surrogate pair prints well formed (Claude Code JSON and Codex text)', { skip: !WELL_FORMED }, () => {
    const cut = `[valorbrain] bloco do subagente ${'\u{1F600}'.slice(0, 1)}`;
    assert.equal(cut.isWellFormed(), false);
    const claude = JSON.parse(renderContext('claude', 'subagent_start', cut, {})).hookSpecificOutput.additionalContext;
    assert.equal(claude.isWellFormed(), true);
    assert.match(claude, /^\[valorbrain\] bloco do subagente /);
    const codex = renderContext('codex', 'subagent_start', cut, {});
    assert.equal(codex.isWellFormed(), true);
    // a whole pair is kept
    assert.ok(renderContext('codex', 'subagent_start', 'ok \u{1F600}', {}).endsWith('\u{1F600}'));
});
