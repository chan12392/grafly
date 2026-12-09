import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGraph } from '../dist/graph/build.js';
import { syncXerj, xerjStatus } from '../dist/search/xerj.js';
import { executeSearch } from '../dist/search/request.js';
import { contextDirFor } from '../dist/context/node-file.js';

test('query-path builds defer the XERJ re-index to the next ask', async () => {
    const root = mkdtempSync(join(tmpdir(), 'grafly-xerj-defer-'));
    const out = contextDirFor(root);
    writeFileSync(join(root, 'a.js'), 'export function alpha() { return 1; }\n');
    await buildGraph(root);
    await syncXerj(root, out, 'embedded');
    assert.equal(xerjStatus(out).fresh, true);

    writeFileSync(join(root, 'b.js'), 'export function bravoQuasar() { return 2; }\n');
    await buildGraph(root, { graphOnly: true });
    assert.equal(xerjStatus(out).fresh, false, 'graphOnly build must not re-index');

    const r = await executeSearch({ command: 'ask', query: 'bravoQuasar', dir: root, opts: { json: true, refresh: false } });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(xerjStatus(out).fresh, true, 'ask re-syncs the stale generation');
    assert.ok(JSON.parse(r.stdout).hits.some(h => /bravoQuasar/.test(JSON.stringify(h))));

    writeFileSync(join(root, 'c.js'), 'export const c = 3;\n');
    await buildGraph(root);
    assert.equal(xerjStatus(out).fresh, true, 'a full build still syncs');
});
