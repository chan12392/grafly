import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../dist/claude/hooks.js';
import { readSession, writeSession } from '../dist/claude/state.js';
import { packageRoot, searchEndpoint, tryResidentSearch } from '../dist/search/client.js';
import { codeStamp } from '../dist/util/code-stamp.js';
import { skillTemplate } from '../dist/claude/skill-template.js';
import background from '../dist/util/background.cjs';

function setup(t) {
    const root = fs.mkdtempSync(join(tmpdir(), 'grafly-hook-cost-'));
    const prior = { ...process.env };
    t.after(() => {
        for (const k of ['CLAUDE_PROJECT_DIR', 'GRAFLY_TEST_STDIN', 'GRAFLY_NO_AUTO_DEEP', 'GRAFLY_READONLY', 'GRAFLY_SEARCH_HOME',
            'GRAFLY_AUTO_DEEP_HOME', 'GRAFLY_NO_AUTO_INDEX', 'GRAFT_NO_AUTO_INDEX'])
            if (prior[k] === undefined) delete process.env[k]; else process.env[k] = prior[k];
    });
    process.env.CLAUDE_PROJECT_DIR = root;
    process.env.GRAFLY_NO_AUTO_DEEP = '1';
    delete process.env.GRAFLY_READONLY;
    return root;
}

test('a duplicate indexed repository startup emits once and resume restores the orientation', async t => {
    const root = setup(t);
    fs.mkdirSync(join(root, '.grafly'));
    fs.writeFileSync(join(root, '.grafly/INDEX.md'), 'index');
    const output = [];
    // The test runner shares stdout for its own serialized reports; capture only the hook's JSON lines.
    const forward = process.stdout.write.bind(process.stdout);
    const write = t.mock.method(process.stdout, 'write', (s, ...rest) => {
        if (typeof s !== 'string' || !s.startsWith('{')) return forward(s, ...rest);
        output.push(JSON.parse(s).hookSpecificOutput);
        return true;
    });
    for (const source of ['startup', 'startup', 'resume']) {
        process.env.GRAFLY_TEST_STDIN = JSON.stringify({ source, session_id: 'one' });
        await main('session-start');
    }
    write.mock.restore();
    assert.equal(output.length, 2);
    assert.equal(output[0].additionalContext, output[1].additionalContext);
    assert.match(output[0].additionalContext, /--source -n 1/);
    assert.ok(skillTemplate().length < 3500);
    for (const flag of ['--read-only', '--depth all', '--no-refresh']) assert.ok(skillTemplate().includes(flag));
});

test('a managed adapter startup leaves the queued Deep work with the original host', async t => {
    const root = setup(t);
    const home = join(root, 'deep');
    fs.mkdirSync(join(root, '.git')); fs.mkdirSync(home);
    process.env.GRAFLY_AUTO_DEEP_HOME = home;
    for (const key of ['GRAFLY_NO_AUTO_INDEX', 'GRAFT_NO_AUTO_INDEX', 'GRAFLY_NO_AUTO_DEEP']) delete process.env[key];
    fs.writeFileSync(join(home, 'auto-deep.json'), JSON.stringify({ enabled: true, roots: [root], transport: 'agent' }));
    process.env.GRAFLY_TEST_STDIN = JSON.stringify({ session_id: 'startup' });
    const wake = t.mock.method(background, 'spawnBackground', () => {});
    await main('session-start', { autoDeepScheduled: true });
    assert.equal(wake.mock.callCount(), 0);
    await main('session-start');
    assert.equal(wake.mock.callCount(), 1);
});

test('Stop reads one transcript snapshot and prevents duplicate billing and tally', async t => {
    const root = setup(t), path = join(root, 'transcript.jsonl');
    const entry = { type: 'assistant', uuid: 'message', message: { id: 'm', model: 'claude-sonnet-4-6',
        usage: { input_tokens: 100 }, content: 'grafly saved ~42 tokens' } };
    fs.writeFileSync(path, [JSON.stringify(entry), JSON.stringify({ ...entry, isSidechain: true }), '{'].join('\n'));
    writeSession(root, 'one', { ...readSession(root, 'one'), turnUsedGraft: true });
    process.env.GRAFLY_TEST_STDIN = JSON.stringify({ session_id: 'one', transcript_path: path });
    const open = fs.openSync;
    let opens = 0;
    const mock = t.mock.method(fs, 'openSync', (p, ...args) => {
        if (p === path) opens++;
        return open(p, ...args);
    });
    syncBuiltinESMExports();
    try {
        await main('stop');
        assert.equal(opens, 1);
        await main('stop');
    } finally { mock.mock.restore(); syncBuiltinESMExports(); }
    const s = readSession(root, 'one');
    assert.equal(s.inputTokensBilled, 100);
    assert.equal(s.reportedTurns, 1);
    assert.equal(s.graftTurns, 1);
    assert.equal(s.turnUsedGraft, false);
});

test('non-search commands skip resident discovery', async t => {
    const root = setup(t);
    process.env.GRAFLY_SEARCH_HOME = root;
    const read = fs.readFileSync;
    const paths = [];
    const mock = t.mock.method(fs, 'readFileSync', (p, ...args) => { paths.push(p); return read(p, ...args); });
    syncBuiltinESMExports();
    try { assert.equal(await tryResidentSearch(['doctor']), false); }
    finally { mock.mock.restore(); syncBuiltinESMExports(); }
    assert.ok(!paths.includes(join(root, 'state.json')));
});

test('prompt retrieval injects the same context from the CLI and the resident', async t => {
    const root = setup(t);
    process.env.GRAFLY_SEARCH_HOME = root;
    const prompt = 'Inspect loadGraph() in read-only mode';
    process.env.GRAFLY_TEST_STDIN = JSON.stringify({ cwd: root, prompt });
    const answer = JSON.stringify({ hits: [{ title: 'loadGraph', pointer: 'src/graph.js:L1-L3' }] });
    const child = t.mock.method(childProcess, 'execFileSync', () => answer);
    syncBuiltinESMExports();
    t.after(() => { child.mock.restore(); syncBuiltinESMExports(); });
    const output = [];
    const write = process.stdout.write.bind(process.stdout);
    t.mock.method(process.stdout, 'write', (s, ...rest) => {
        if (typeof s !== 'string' || !s.startsWith('{')) return write(s, ...rest);
        output.push(s);
        return true;
    });

    await t.test('without resident state it calls the CLI in the project directory', async () => {
        await main('prompt');
        assert.equal(child.mock.callCount(), 1);
        const [node, [entry, ...args], opts] = child.mock.calls[0].arguments;
        assert.equal(node, process.execPath);
        assert.equal(entry, join(packageRoot, 'dist/entry.js'));
        assert.deepEqual(args, ['ask', prompt, '.', '--json', '-n', '3', '--read-only']);
        assert.equal(opts.cwd, root);
        assert.match(JSON.parse(output[0]).hookSpecificOutput.additionalContext, /src\/graph\.js:L1-L3/);
    });

    await t.test('a compatible resident answers in the hook without a CLI child', async t => {
        let request;
        const server = createServer(socket => {
            createInterface({ input: socket }).once('line', line => {
                request = JSON.parse(line);
                socket.end(JSON.stringify({ stdout: answer, stderr: 'resident diagnostic', exitCode: 0 }) + '\n');
            });
        });
        server.listen(searchEndpoint());
        t.after(() => server.close());
        await once(server, 'listening');
        fs.writeFileSync(join(root, 'state.json'), JSON.stringify({ packageRoot, code: codeStamp(), token: 'test', features: ['read-only'] }));
        await main('prompt');
        assert.equal(child.mock.callCount(), 1);
        assert.equal(request.cwd, root);
        assert.equal(request.query, prompt);
        assert.equal(request.opts.limit, '3');
        assert.equal(request.opts.json, true);
        assert.equal(request.env.GRAFLY_READONLY, '1');
        assert.deepEqual(output, [output[0], output[0]]);
    });
});
