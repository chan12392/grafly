import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

test('a standalone read leaves Brain, host setup and graph commands unloaded', t => {
    const dir = mkdtempSync(join(tmpdir(), 'grafly-startup-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, 'sample.txt'), 'hello\n');
    const dist = new URL('../dist/', import.meta.url);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GRAFLY|GRAFT|MC)_/i.test(key)));
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('entry.js', dist)), 'read', 'sample.txt'], {
        cwd: dir, windowsHide: true, timeout: 20000, stdio: ['ignore', 'ignore', 'inherit'],
        env: { ...env, GRAFLY_NO_DAEMON: '1', DO_NOT_TRACK: '1', NODE_V8_COVERAGE: dir },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0);
    const profile = readdirSync(dir).find(name => name.startsWith(`coverage-${result.pid}-`));
    assert.ok(profile, 'expected V8 coverage for the CLI process');
    const scripts = JSON.parse(readFileSync(join(dir, profile), 'utf8')).result.map(script => script.url);
    assert.ok(scripts.includes(new URL('tool-output/output.js', dist).href), 'read action ran');
    const modules = scripts.filter(url => url.startsWith(dist.href)).map(url => url.slice(dist.href.length));
    const commandModules = ['hosts/init.js', 'hosts/plan.js', 'hosts/retract.js',
        'ai/providers.js', 'claude/init.js', 'graph/workspace.js'];
    assert.deepEqual(modules.filter(path => path.startsWith('brain/') || commandModules.includes(path)), []);
});
