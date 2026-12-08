import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createCli } from '../dist/cli.js';
import { hostDoctor } from '../dist/hosts/doctor.js';
import { installCodexHooks } from '../dist/hosts/codex-hooks.js';
import { installClaudeGlobal } from '../dist/hosts/claude-global.js';
import { installDevinHooks } from '../dist/hosts/devin-hooks.js';
import { installAntigravitySkill } from '../dist/hosts/antigravity.js';
import { upsertSection } from '../dist/hosts/sections.js';

test('doctor checks the installed host layouts, detects drift and preserves user settings', t => {
    const home = mkdtempSync(join(tmpdir(), 'grafly-doctor-'));
    const root = join(home, 'repo'), devin = join(home, 'devin');
    for (const dir of [root, devin, join(home, '.codex')]) mkdirSync(dir);
    const prior = process.env.GRAFLY_DEVIN_DIR;
    process.env.GRAFLY_DEVIN_DIR = devin;
    t.after(() => { if (prior === undefined) delete process.env.GRAFLY_DEVIN_DIR; else process.env.GRAFLY_DEVIN_DIR = prior; });
    installCodexHooks(home);
    installClaudeGlobal(home);
    installDevinHooks(home);
    installAntigravitySkill(home);
    upsertSection(join(root, 'AGENTS.md'), 'Use Grafly.');
    let version = '1.2.3';
    const run = (options = {}) => hostDoctor(root, { home, probe: () => ({ version }), contextDir: join(root, 'index'), ...options });
    const initial = run({ readOnly: true });
    assert.equal(initial.ok, true, JSON.stringify(initial.hosts));
    assert.equal(existsSync(initial.path), false);
    const snapshot = run().path;
    assert.equal(snapshot, join(root, 'index', '.cache', 'doctor-hosts.json'));
    const recorded = readFileSync(snapshot, 'utf8');
    version = '1.3.0';
    const hooks = join(home, '.codex', 'hooks.json');
    writeFileSync(hooks, '{"hooks":{"Stop":[]},"keep":true}');
    writeFileSync(join(devin, 'config.json'), '{');
    writeFileSync(join(home, '.gemini/skills/grafly/SKILL.md'), 'foreign skill');
    const changed = run({ readOnly: true });
    assert.equal(changed.ok, false);
    assert.ok(changed.hosts.every(h => h.changed && h.previous === '1.2.3'));
    assert.match(changed.hosts.find(h => h.host === 'codex').issues.join(), /codex-hooks differs/);
    assert.match(changed.hosts.find(h => h.host === 'devin').issues.join(), /unreadable or invalid/);
    assert.match(changed.hosts.find(h => h.host === 'agy').issues.join(), /skill differs/);
    assert.equal(readFileSync(hooks, 'utf8'), '{"hooks":{"Stop":[]},"keep":true}');
    assert.equal(readFileSync(snapshot, 'utf8'), recorded);
    const unavailable = run({ probe: h => h === 'codex' ? {} : { error: 'timeout' } });
    assert.match(unavailable.hosts[1].issues.join(), /missing from PATH/);
    assert.equal(readFileSync(snapshot, 'utf8'), recorded);
    run();
    assert.ok(run().hosts.every(h => !h.changed));
});

test('doctor CLI probes the four version commands, including agy, without running hook commands', async t => {
    const repo = mkdtempSync(join(tmpdir(), 'grafly-doctor-cli-'));
    const bin = join(repo, 'bin');
    mkdirSync(bin);
    const hosts = ['claude', 'codex', 'devin', 'agy'];
    for (const host of hosts) writeFileSync(join(bin, host + (process.platform === 'win32' ? '.exe' : '')), '');
    const pathKey = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH');
    const priorPath = process.env[pathKey], priorExit = process.exitCode;
    process.env[pathKey] = bin;
    const commands = [], logs = [];
    const mock = t.mock.method(child, 'spawnSync', (command, args, opts) => {
        commands.push(command);
        assert.deepEqual(args, ['--version']);
        assert.equal(opts.windowsHide, true);
        assert.ok(opts.timeout > 0);
        return { stdout: 'v2.10.1-beta.3\n', stderr: '', status: 0 };
    });
    const log = t.mock.method(console, 'log', s => logs.push(s));
    syncBuiltinESMExports();
    try {
        await createCli().parseAsync(['doctor', repo, '--read-only', '--json'], { from: 'user' });
        const report = JSON.parse(logs[0]);
        assert.deepEqual(report.hosts.map(h => [h.host, h.version]), hosts.map(h => [h, '2.10.1-beta.3']));
        assert.deepEqual(commands.map(p => p.split(/[\\/]/).at(-1).toLowerCase().replace(/\.exe$/, '')), hosts);
        assert.equal(existsSync(report.path), false);
    } finally {
        mock.mock.restore(); log.mock.restore(); syncBuiltinESMExports();
        process.env[pathKey] = priorPath; process.exitCode = priorExit;
    }
});
