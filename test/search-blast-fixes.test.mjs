import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { grepGraph } from '../dist/search/grep.js';
import { formatGrepResult } from '../dist/search/grep-cli.js';
import { blastRadius } from '../dist/blast/blast.js';
import { changedFiles } from '../dist/blast/diff.js';

function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), 'grafly-fixes-'));
    t.after(() => {
        assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep));
        rmSync(root, { recursive: true, force: true });
    });
    return root;
}

test('grep line anchors match in CRLF files', t => {
    const root = fixture(t);
    writeFileSync(join(root, 'a.js'), 'function done() {\r\n  return 1;\r\n}\r\n');
    const graph = {
        nodes: [
            { id: 'a.js', name: 'a.js', kind: 'file', path: 'a.js', span: 'L1-L3' },
            { id: 'a.js#done', name: 'done', kind: 'function', path: 'a.js', span: 'L1-L3' },
        ],
        edges: [],
    };
    const result = grepGraph(graph, root, '1;$');
    assert.equal(result.totalHits, 1);
    assert.equal(result.groups[0].symbol.name, 'done');
    assert.equal(result.groups[0].hits[0].text, 'return 1;');
});

test('grep retains a late definition at the hit cap and accounts for every omitted reference', t => {
    const root = fixture(t);
    writeFileSync(join(root, 'a.js'), 'flush();\n'.repeat(320));
    writeFileSync(join(root, 'z.js'), 'function flush() {}\n');
    const graph = { nodes: [
        ...['a.js', 'z.js'].map(path => ({ id: path, path, name: path, kind: 'file', span: 'L1-L321' })),
        { id: 'z.js#flush', path: 'z.js', name: 'flush', kind: 'function', span: 'L1-L1' },
    ], edges: [] };
    for (const [pattern, opts] of [['flush', { fixed: true }], ['FLUSH', { ignoreCase: true }]]) {
        const r = grepGraph(graph, root, pattern, opts);
        assert.equal(r.groups[0].symbol.name, 'flush');
        assert.deepEqual(r.groups[0].hits, [{ line: 1, text: 'function flush() {}' }]);
        assert.equal(r.totalHits, 300);
        assert.equal(r.truncated.hits, 21);
        assert.equal(r.groups[1].hits.at(-1).line, 299);
    }
    assert.equal(grepGraph(graph, root, 'fl.sh', { maxHits: 1 }).groups[0].path, 'a.js');
    writeFileSync(join(root, 'z.js'), 'function flushCache() {}\n');
    assert.equal(grepGraph(graph, root, 'flush', { fixed: true, maxHits: 1 }).groups[0].path, 'a.js');
});

test('human grep ranges preserve gaps, different text and every original JSON hit', t => {
    const root = fixture(t);
    writeFileSync(join(root, 'a.js'), 'run();\nrun();\n\nrun();\nreturn run();\n');
    const graph = { nodes: [{ id: 'a.js', name: 'a.js', kind: 'file', path: 'a.js', span: 'L1-L5' }], edges: [] };
    const result = grepGraph(graph, root, 'run');
    assert.match(formatGrepResult(result), /L1-L2: run\(\);\n  L4: run\(\);\n  L5: return run\(\);/);
    assert.deepEqual(result.groups[0].hits.map(h => h.line), [1, 2, 4, 5]);
});

test('blast keeps both symbols when two spans are identical', () => {
    const graph = {
        nodes: [
            { id: 'a.js', name: 'a.js', kind: 'file', path: 'a.js', span: 'L1-L5' },
            { id: 'a.js#x', name: 'x', kind: 'function', path: 'a.js', span: 'L2-L4' },
            { id: 'a.js#y', name: 'y', kind: 'variable', path: 'a.js', span: 'L2-L4' },
        ],
        edges: [],
    };
    const report = blastRadius(graph, [{ path: 'a.js', status: 'modified', ranges: [{ start: 3, end: 3 }], hunks: [] }], 'test', { depth: 1 });
    assert.deepEqual(report.seeds.map(s => s.name).sort(), ['x', 'y']);
});

test('multi-file blast reuses the graph scans and retains each origin and shortest depth', () => {
    const names = ['a/start.js', 'b/start.js', 'via/step.js', 'client/end.js'];
    const nodes = names.flatMap(path => [
        { id: path, name: path, kind: 'file', path, span: 'L1-L8' },
        { id: path + '#f', name: 'f', kind: 'function', path, span: 'L2-L7' },
    ]);
    const edges = [[2, 0], [3, 2], [3, 1], [2, 3]].map(([from, to]) =>
        ({ source: names[from] + '#f', target: names[to] + '#f', relation: 'calls' }));
    const changes = names.slice(0, 2).map(path =>
        ({ path, status: 'modified', ranges: [{ start: 2, end: 2 }], hunks: [] }));
    let edgeScans = 0;
    const graph = { nodes, get edges() { edgeScans++; return edges; } };
    blastRadius(graph, changes.slice(0, 1), 'test', { depth: 2 });
    const single = edgeScans;
    edgeScans = 0;
    const report = blastRadius(graph, changes, 'test', { depth: 2 });
    assert.equal(report.impacted.find(n => n.path === names[3]).depth, 1);
    assert.deepEqual([...report.modules.find(m => m.files.includes(names[3])).from].sort(), names.slice(0, 2));
    assert.equal(edgeScans, single);
});

test('blast chooses innermost spans per hunk in graph order', () => {
    const path = 'nested.js';
    const spans = ['L1-L20', 'L4-L9', 'L2-L8', 'L4-L8', 'L3-L7', 'L4-L8', 'L13-L16'];
    const nodes = spans.map((span, i) => ({
        id: String(i), name: String(i), kind: 'function', path, span,
    }));
    nodes.push({ id: path, name: path, kind: 'file', path, span: 'L1-L20' });
    const ranges = [{ start: 5, end: 6 }, { start: 9, end: 9 }, { start: 14, end: 14 }];
    const report = blastRadius({ nodes, edges: [] }, [{ path, status: 'modified', ranges, hunks: [] }],
        'test', { depth: 1 });
    assert.deepEqual(report.seeds.map(s => s.id), ['3', '4', '5', '1', '6']);
});

test('blast diff paths are relative to an index root below the git top level', t => {
    const root = fixture(t), sub = join(root, 'pkg');
    mkdirSync(sub);
    const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true, stdio: 'pipe' });
    git('init', '-q');
    git('config', 'user.name', 'Grafly test');
    git('config', 'user.email', 'grafly@example.invalid');
    writeFileSync(join(sub, 'a.js'), 'export const a = 1;\n');
    writeFileSync(join(root, 'outside.js'), 'export const o = 1;\n');
    git('add', '.');
    git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'baseline');
    writeFileSync(join(sub, 'a.js'), 'export const a = 2;\n');
    writeFileSync(join(root, 'outside.js'), 'export const o = 2;\n');
    const { files } = changedFiles(sub);
    assert.deepEqual(files.map(f => f.path), ['a.js']);
});
