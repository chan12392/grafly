import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { isBundledAsset, walkDir } from '../dist/ingest/fs.js';
import { buildGraph } from '../dist/graph/build.js';
import { contextDirFor } from '../dist/context/node-file.js';
import { dropIdleGraphs, loadGraphCached, __parseCount } from '../dist/graph/load.js';

// A few small files per run, left for the system's temp cleanup.
const scratch = () => mkdtempSync(join(tmpdir(), 'grafly-bundled-'));

test('only hashed files inside a bundle directory count as bundled', () => {
    for (const path of ['app/assets/pixi-BuISOEwt.js', 'app\\assets\\pdf-C29Kh7HW.js', 'a/assets/pdf.worker.min-Dx3_a-9Z.mjs',
        'site/static/chunks/main-4f2a9c1e.js', 'app/assets/index-BF9Ae4lN.css'])
        assert.equal(isBundledAsset(path), true, path);
    for (const path of ['app/assets/board-textview.js', 'app/assets/icon-Download.js', 'src/pixi-BuISOEwt.js', 'app/assets/main.js', 'app/assets/pixi-BuISOEwt.ts',
        'research/on-G2-probe.mjs', 'docs/cap-done/cap-4T-UdNyyUBQ.mjs', 'assets-BuISOEwt.js'])
        assert.equal(isBundledAsset(path), false, path);
    assert.equal(isBundledAsset('app/assets/pixi-BuISOEwt.js', new Set(['assets'])), false);
});

test('walks skip bundled assets with and without Git', () => {
    const root = scratch();
    mkdirSync(join(root, 'app/assets'), { recursive: true });
    for (const name of ['app/main.js', 'app/assets/helper.js', 'app/assets/pixi-BuISOEwt.js'])
        writeFileSync(join(root, name), 'export const value = 1;\n');
    const names = (includes) => walkDir(root, includes).map(file => relative(root, file).replace(/\\/g, '/')).sort();
    const kept = ['app/assets/helper.js', 'app/main.js'];
    assert.deepEqual(names(), kept);
    assert.deepEqual(names(new Set(['assets'])), [...kept, 'app/assets/pixi-BuISOEwt.js'].sort());
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: root, windowsHide: true }).status, 0);
    assert.deepEqual(names(), kept);
});

test('idle graphs leave the cache and are parsed again on demand', async () => {
    const root = scratch();
    writeFileSync(join(root, 'alpha.js'), 'export function alpha() { return 1; }\n');
    await buildGraph(root);
    const outDir = contextDirFor(root);
    dropIdleGraphs(0);
    const before = __parseCount.graph;
    assert.ok(loadGraphCached(outDir));
    assert.equal(dropIdleGraphs(60 * 60 * 1000), 0, 'a recently used graph stays');
    loadGraphCached(outDir);
    assert.equal(__parseCount.graph, before + 1);
    assert.equal(dropIdleGraphs(0), 1);
    assert.ok(loadGraphCached(outDir));
    assert.equal(__parseCount.graph, before + 2);
});
