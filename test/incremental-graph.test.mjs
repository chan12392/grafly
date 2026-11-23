import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { buildGraph } from '../dist/graph/build.js';
import { ensureFreshGraph } from '../dist/graph/refresh.js';
import { readGraph } from '../dist/graph/write.js';

test('incremental build and query refresh agree with clean builds after editing real Grafly files', async t => {
    const scratch = mkdtempSync(join(tmpdir(), 'grafly-incremental-graph-'));
    t.after(() => {
        assert.equal(dirname(resolve(scratch)), resolve(tmpdir()));
        rmSync(scratch, { recursive: true, force: true });
    });
    const root = join(scratch, 'repo');
    for (const path of ['util/paths.js', 'graph/scopes.js', 'graph/traverse.js', 'graph/relations.js']) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        copyFileSync(new URL(`../dist/${path}`, import.meta.url), join(root, path));
    }
    const opts = { graphOnly: true };
    const initial = await buildGraph(root, opts);
    assert.deepEqual(initial.errors, []);
    const hasCall = (graph, target) => graph.edges.some(edge => edge.relation === 'calls'
        && edge.source === 'graph/traverse.js#resolveSymbol' && edge.target === target);
    const target = 'util/paths.js#normalizePathPrefix';
    assert.ok(hasCall(readGraph(initial.graphPath), target));

    for (const [path, oldName, newName] of [
        ['util/paths.js', 'normalizePathPrefix', 'normalizePathSuffix'],
        ['graph/scopes.js', 'pathUnderPrefix', 'pathWithinTree'],
    ]) {
        const file = join(root, path);
        writeFileSync(file, readFileSync(file, 'utf8').replaceAll(oldName, newName));
    }
    renameSync(join(root, 'graph/relations.js'), join(root, 'graph/links.js'));
    const pathsFile = join(root, 'util/paths.js');
    const mtime = new Date('2025-01-01T00:00:00Z');
    utimesSync(pathsFile, mtime, mtime);
    const warm = await buildGraph(root, opts);
    assert.deepEqual(warm.errors, []);
    assert.equal(warm.reused, 1, 'replay the unchanged caller across edits to its imports');
    assert.equal(warm.parsed, 3);

    async function compareCold(stage) {
        const cold = await buildGraph(root, { ...opts, contextDir: join(scratch, stage), reuse: false });
        assert.deepEqual(cold.errors, []);
        assert.equal(cold.reused, 0);
        const actual = readGraph(warm.graphPath);
        const expected = readGraph(cold.graphPath);
        // writeGraph sorts both arrays. Comparing all records also catches duplicates and span drift.
        assert.deepEqual(actual.nodes, expected.nodes);
        assert.deepEqual(actual.edges, expected.edges);
        return actual;
    }
    assert.equal(hasCall(await compareCold('cold-after-build'), target), false);

    const original = readFileSync(new URL('../dist/util/paths.js', import.meta.url), 'utf8');
    writeFileSync(pathsFile, original);
    utimesSync(pathsFile, mtime, mtime);
    assert.equal((await ensureFreshGraph(root)).refreshed, true);
    assert.ok(hasCall(await compareCold('cold-after-refresh'), target));
});
