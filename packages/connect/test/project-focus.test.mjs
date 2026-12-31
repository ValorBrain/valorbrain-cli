// #967: `--project` wrote directories[<dir>].project and the prompt hook reads
// projects[], so the slug was confirmed on screen and never sent. The two ends
// run here as the person runs them: the CLI, then the hook, in one home.
// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { writeCreds } from '../hook.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'index.mjs');
const homes = [];
process.on('exit', () => { for (const h of homes) rmSync(h, { recursive: true, force: true }); });

/** A disposable home with credentials for a local engine, `connect` and the prompt hook run as processes. */
async function withHome(run) {
    const cues = [];
    const server = createServer((req, res) => {
        let raw = '';
        req.on('data', (d) => { raw += d; });
        req.on('end', () => {
            if (req.url === '/api/v1/hooks/cue') cues.push(JSON.parse(raw));
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, context: 'ctx' }));
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    const h = realpathSync(mkdtempSync(join(tmpdir(), 'vb-connect-project-')));
    homes.push(h);
    writeCreds(h, { api: url, token: 'vbm_test', harness: 'claude-code' });
    const node = (args, cwd, stdin = '') => new Promise((resolve) => {
        const env = { PATH: process.env.PATH, HOME: h, USERPROFILE: h, NO_COLOR: '1' };
        const child = execFile(process.execPath, [CLI, ...args], { env, cwd, timeout: 30_000 }, (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr }));
        child.stdin.end(stdin);
    });
    const dir = (rel) => { mkdirSync(join(h, rel), { recursive: true }); return join(h, rel); };
    const config = join(h, '.valorbrain', 'context-focus.json');
    let session = 0;
    try {
        await run({
            h, dir, config,
            project: (cwd, value) => node(['--project', value], cwd),
            read: () => JSON.parse(readFileSync(config, 'utf-8')),
            write: (doc) => writeFileSync(config, typeof doc === 'string' ? doc : JSON.stringify(doc)),
            /** The slug a prompt typed in `cwd` sends (undefined: none). */
            sent: async (cwd) => {
                cues.length = 0;
                const r = await node(['hook', 'prompt', '--harness=claude-code'], cwd, JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: `s${++session}`, cwd, prompt: 'where did we stop on the release' }));
                assert.equal(r.code, 0, r.stderr);
                assert.equal(cues.length, 1, r.stderr);
                assert.equal(JSON.stringify(cues).includes(h), false, 'no local path leaves the machine');
                return cues[0].project;
            },
        });
    } finally {
        server.close();
    }
}

test('--project, then a prompt in the same directory: the slug is sent; off stops it', () => withHome(async ({ dir, config, project, sent }) => {
    const app = dir('work/app'), sub = dir('work/app/src'), other = dir('work/other');
    assert.equal(await sent(app), undefined);

    const set = await project(app, 'My-App');
    assert.equal(set.code, 0, set.stderr);
    assert.match(set.stdout, /→ my-app/);
    assert.equal(statSync(config).mode & 0o777, 0o600);
    assert.equal(await sent(app), 'my-app');
    assert.equal(await sent(sub), 'my-app');
    assert.equal(await sent(other), undefined);

    assert.equal((await project(app, 'renamed')).code, 0);
    assert.equal(await sent(app), 'renamed');

    const off = await project(app, 'off');
    assert.equal(off.code, 0, off.stderr);
    assert.match(off.stdout, /cleared/);
    assert.equal(await sent(app), undefined);
}));

test('a directory bound by 0.16.2 to 0.17.2 sends its slug without running --project again', () => withHome(async ({ dir, project, read, write, sent }) => {
    const app = dir('work/app'), nested = dir('work/app/nested'), focused = dir('work/focused');
    const topics = { root: focused, topics: ['atlas'] };
    write({ version: 1, projects: [{ root: app, project: 'mine' }, topics], directories: { [app]: { project: 'older' }, [nested]: { project: 'nested-app' }, [focused]: { project: 'focused-app' }, [join(app, 'gone')]: { project: 'gone' }, [dir('bad')]: { project: '/etc/passwd' } } });
    assert.equal(await sent(nested), 'nested-app');
    assert.equal(await sent(focused), 'focused-app', 'the topics entry of the same directory had no slug of its own');
    assert.equal(await sent(app), 'mine', 'an entry the person wrote in projects[] wins');
    assert.equal(await sent(dir('bad')), undefined);

    // Off reaches the old record too.
    assert.equal((await project(nested, 'off')).code, 0);
    assert.equal(await sent(nested), 'mine', 'back to the directory above');
    assert.equal((await project(focused, 'off')).code, 0);
    assert.equal(await sent(focused), undefined);
    assert.deepEqual(read().projects, [{ root: app, project: 'mine' }, topics]);
}));

test('the profiles already in projects[] stay as they were', () => withHome(async ({ h, dir, project, read, write, sent }) => {
    const app = dir('work/app'), other = dir('work/other');
    symlinkSync(app, join(h, 'link'));
    const mine = { root: join(h, 'link'), topics: ['atlas', 'atlasweb'], resume: { topic: 'orion', session: 'rollout-7' }, note: 'mine' };
    const rest = [{ root: other, topics: ['orion'], project: 'other-app' }, { root: join(h, 'gone'), topics: ['x'] }, null];
    write({ custom: 'keep me', projects: [mine, ...rest] });

    assert.equal((await project(app, 'my-app')).code, 0);
    assert.deepEqual(read(), { custom: 'keep me', projects: [{ ...mine, project: 'my-app' }, ...rest] });
    assert.equal(await sent(app), 'my-app');
    assert.equal(await sent(other), 'other-app');

    assert.equal((await project(app, 'off')).code, 0);
    assert.deepEqual(read(), { custom: 'keep me', projects: [mine, ...rest] });
}));

test('off says when the directory above still sends its slug', () => withHome(async ({ dir, project, sent }) => {
    const app = dir('work/app'), sub = dir('work/app/src');
    await project(app, 'my-app');
    await project(sub, 'sub-app');
    assert.equal(await sent(sub), 'sub-app');
    const off = await project(sub, 'off');
    assert.equal(off.code, 0);
    assert.ok(off.stdout.includes(`my-app still applies here, from ${app}`), off.stdout);
    assert.equal(await sent(sub), 'my-app');
}));

test('a context-focus.json that cannot be read is left alone, and --project says so', () => withHome(async ({ dir, config, project, write }) => {
    const app = dir('work/app');
    for (const raw of ['{ "projects": [ { "root": "/x", "topics": ["atlas"] }, ] }', '[]', '{"projects":{}}']) {
        write(raw);
        const r = await project(app, 'my-app');
        assert.equal(r.code, 2, raw);
        assert.ok(r.stderr.includes(config), r.stderr);
        assert.equal(readFileSync(config, 'utf-8'), raw);
    }
    rmSync(config);
    assert.equal((await project(app, 'off')).code, 0);
    assert.equal(existsSync(config), false, 'nothing to clear, nothing to write');
}));
