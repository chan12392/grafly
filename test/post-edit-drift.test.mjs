import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readStats } from '../dist/claude/state.js';

const repo = fileURLToPath(new URL('..', import.meta.url));

test('the post-edit hook counts drifted files from the build fingerprint without a check child', () => {
    const root = mkdtempSync(join(tmpdir(), 'grafly-drift-'));
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/a.js'), 'export function total(xs) {\n    return xs.length;\n}\n');
    writeFileSync(join(root, 'src/b.js'), "import { total } from './a.js';\nexport function mean(xs) {\n    return total(xs);\n}\n");
    const node = (args, env = {}) => spawnSync(process.execPath, args,
        { cwd: root, env: { ...process.env, ...env }, windowsHide: true, encoding: 'utf8' });
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: root, windowsHide: true }).status, 0);
    assert.equal(node([join(repo, 'dist/cli.js'), 'build', '.']).status, 0);
    // Any CLI child the hook starts would leave this marker behind.
    const outside = mkdtempSync(join(tmpdir(), 'grafly-drift-cli-'));
    const marker = join(outside, 'child-ran');
    const cli = join(outside, 'fake-cli.cjs');
    writeFileSync(cli, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '');`);
    const hooks = pathToFileURL(join(repo, 'dist/claude/hooks.js')).href;
    const edit = file => node(['--input-type=module', '-e', `const m = await import(${JSON.stringify(hooks)}); await m.main('post-edit');`],
        { GRAFLY_TEST_CLI: cli, GRAFLY_TEST_STDIN: JSON.stringify({ cwd: root, session_id: 's', tool_input: { file_path: join(root, file) } }) });
    writeFileSync(join(root, 'src/a.js'), 'export function total(xs) {\n    return xs.length + 0;\n}\n');
    assert.equal(edit('src/a.js').status, 0);
    assert.deepEqual([readStats(root).dirty, readStats(root).staleCount], [true, 1]);
    writeFileSync(join(root, 'src/c.js'), 'export const c = 1;\n');
    assert.equal(edit('src/c.js').status, 0);
    assert.equal(readStats(root).staleCount, 2);
    assert.equal(existsSync(marker), false, 'no grafly check child was started');
});
