import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, renameSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { walkDir } from '../dist/ingest/fs.js';
import { writeGraph, wiringPath, traversePath } from '../dist/graph/write.js';
import { enrichGraph, CHECKPOINT_COST_RATIO } from '../dist/graph/enrich.js';

// Fixtures live in the OS temp directory, which the OS cleans.
const tmp = (prefix) => mkdtempSync(join(tmpdir(), prefix));
function put(root, rel, body = 'x = 1\n') {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), body);
}
function venvRepo(git) {
    const root = tmp('grafly-venv-');
    if (git) assert.equal(spawnSync('git', ['init', '--quiet'], { cwd: root, windowsHide: true }).status, 0);
    put(root, 'app/main.py');
    // A venv that is neither named venv nor gitignored, as QA artifacts leave behind.
    put(root, 'qa-artifacts/release-py311/pyvenv.cfg', 'home = C:/Python311\n');
    put(root, 'qa-artifacts/release-py311/Lib/site-packages/pkg/mod.py');
    put(root, 'qa-artifacts/notes/check.py');
    return root;
}
const rels = (root, files) => files.map((f) => relative(root, f).replace(/\\/g, '/')).sort();

for (const git of [true, false]) {
    test(`walkDir skips an unignored Python virtual environment (${git ? 'git' : 'filesystem'} walk)`, () => {
        const root = venvRepo(git);
        assert.deepEqual(rels(root, walkDir(root)), ['app/main.py', 'qa-artifacts/notes/check.py']);
    });
    test(`--include-dir of the venv directory name restores it (${git ? 'git' : 'filesystem'} walk)`, () => {
        const root = venvRepo(git);
        const files = rels(root, walkDir(root, new Set(['release-py311'])));
        assert.ok(files.includes('qa-artifacts/release-py311/Lib/site-packages/pkg/mod.py'), files.join(','));
    });
}

function graph() {
    return {
        meta: { version: 1, nodeCount: 1, edgeCount: 0, languages: ['python'], extensions: ['.py'], scopes: [] },
        nodes: [{ id: 'a.py#f', name: 'f', kind: 'function', path: 'a.py', span: 'L1-L1', origin: 'extracted', body_hash: 'h', summary: 'old' }],
        edges: [],
    };
}

test('writeGraph traverse "touch" keeps the sidecar bytes and leaves it fresh', () => {
    const out = tmp('grafly-touch-');
    const g = graph();
    writeGraph(g, out);
    const before = readFileSync(traversePath(out), 'utf8');
    // Repeat: a same-millisecond flush is what exposed whole-ms touch times on CI.
    for (let i = 0; i < 50; i++) {
        g.nodes[0].summary = `new summary ${i}`;
        writeGraph(g, out, { traverse: 'touch' });
        assert.ok(statSync(traversePath(out)).mtimeMs >= statSync(wiringPath(out)).mtimeMs, `sidecar must not look stale (flush ${i})`);
    }
    assert.equal(readFileSync(traversePath(out), 'utf8'), before);
    assert.match(readFileSync(wiringPath(out), 'utf8'), /new summary/);
});

test('writeGraph traverse "touch" writes a missing sidecar', () => {
    const out = tmp('grafly-touch-missing-');
    writeGraph(graph(), out);
    renameSync(traversePath(out), traversePath(out) + '.moved');
    writeGraph(graph(), out, { traverse: 'touch' });
    assert.ok(existsSync(traversePath(out)));
});

test('crux checkpoints back off to keep flush cost bounded', async (t) => {
    const saved = [process.env.GRAFLY_CRUX_CHECKPOINT_MS, process.env.GRAFT_CRUX_CHECKPOINT_MS];
    delete process.env.GRAFLY_CRUX_CHECKPOINT_MS; delete process.env.GRAFT_CRUX_CHECKPOINT_MS;
    const realNow = Date.now;
    let clock = 1_000_000;
    Date.now = () => clock;
    t.after(() => {
        Date.now = realNow;
        if (saved[0] !== undefined) process.env.GRAFLY_CRUX_CHECKPOINT_MS = saved[0];
        if (saved[1] !== undefined) process.env.GRAFT_CRUX_CHECKPOINT_MS = saved[1];
    });
    const nodes = [], sources = new Map();
    for (let i = 0; i < 30; i++) {
        nodes.push({ id: `f${i}.py#f`, name: 'f', kind: 'function', path: `f${i}.py`, span: 'L1-L1', body_hash: String(i) });
        sources.set(`f${i}.py`, 'def f(): pass\n');
    }
    // Each file costs 20 s of model time; each flush costs 5 s of disk time.
    const summarizer = { describeFile: async ({ nodes: refs }) => { clock += 20_000; return refs.map((r) => ({ id: r.id, summary: 's', crux_start: 0, crux_end: 0 })); } };
    const flushes = [];
    await enrichGraph(nodes, new Map(), sources, { summarizer, concurrency: 1, checkpoint: () => { flushes.push(clock); clock += 5_000; } });
    assert.ok(flushes.length >= 2, `flushed ${flushes.length} times`);
    // After the first flush the gap is at least ratio x flush cost, not the 15 s floor.
    for (let i = 1; i < flushes.length; i++) assert.ok(flushes[i] - flushes[i - 1] >= 5_000 * CHECKPOINT_COST_RATIO, String(flushes));
    assert.ok(flushes.length <= 8, `unbounded flushes: ${flushes.length}`);
});
