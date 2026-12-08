import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

test('package entrypoint loads the full CLI and preserves adjacent command registrations', () => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GRAFLY|GRAFT|MC)_/i.test(key)));
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../dist/entry.js', import.meta.url)), '--help'], {
        cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8', windowsHide: true, timeout: 20000,
        env: { ...env, GRAFLY_NO_DAEMON: '1', GRAFLY_JUDGMENT_CONFIG: '0', DO_NOT_TRACK: '1' },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    for (const command of ['build', 'ask', 'grep', 'callers', 'blast', 'feedback', 'run', 'read', 'output'])
        assert.match(result.stdout, new RegExp(`^\\s+${command}(?:\\s|\\[|\\()`, 'm'));
    assert.doesNotMatch(result.stdout, /^\s+(?:mc-runtime|mc-analyzer|viz)(?:\s|\[|\()/m);
});

test('retired HTML export flags fail during argument parsing', () => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GRAFLY|GRAFT|MC)_/i.test(key)));
    for (const [args, message] of [
        [['blast', '--export-viz'], /unknown option '--export-viz'/],
        [['blast', '--title'], /unknown option '--title'/],
    ]) {
        const result = spawnSync(process.execPath, [fileURLToPath(new URL('../dist/entry.js', import.meta.url)), ...args], {
            cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8', windowsHide: true, timeout: 20000,
            env: { ...env, GRAFLY_NO_DAEMON: '1', GRAFLY_JUDGMENT_CONFIG: '0', DO_NOT_TRACK: '1' },
        });
        assert.ifError(result.error);
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, message);
    }
});

test('commands outside the resident path load Brain, host setup and graph modules only on demand', () => {
    // Walk the static import graph from cli.js; dynamic import() is deferred by design.
    const dist = fileURLToPath(new URL('../dist/', import.meta.url));
    const seen = new Set();
    const visit = (file) => {
        if (seen.has(file)) return;
        seen.add(file);
        const text = readFileSync(file, 'utf8');
        for (const [, spec] of text.matchAll(/^\s*(?:import|export)\s[^'"]*?from\s*['"](\.{1,2}\/[^'"]+)['"]/gm))
            visit(join(dirname(file), spec));
    };
    visit(join(dist, 'cli.js'));
    const loaded = [...seen].map(file => relative(dist, file).replaceAll('\\', '/'));
    assert.ok(loaded.includes('search/commands.js'), 'walk reached the static graph');
    const commandModules = ['hosts/init.js', 'hosts/plan.js', 'hosts/retract.js',
        'ai/providers.js', 'claude/init.js', 'graph/workspace.js'];
    assert.deepEqual(loaded.filter(path => path.startsWith('brain/') || commandModules.includes(path)), []);
});
