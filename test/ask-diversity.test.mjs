import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fileFirstRoundRobin } from '../dist/ask/file-selection.js';

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function repo(t, files) {
    const root = mkdtempSync(join(tmpdir(), 'grafly-ask-diversity-'));
    t.after(() => {
        assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep));
        rmSync(root, { recursive: true, force: true });
    });
    for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), text);
    }
    return root;
}
function grafly(root, ...args) {
    const result = spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', windowsHide: true,
        timeout: 120000, env: { ...process.env, GRAFLY_NO_DAEMON: '1', GRAFLY_CIRCUIT_LOG: '0', NO_COLOR: '1' } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
}
const ranked = (out) => out.split('\n').filter((line) => /^\d+\. /.test(line));

test('bounded file selection skips a tail that cannot appear even before a late group', () => {
    let tailReads = 0;
    const entries = [
        {group: 'a', value: 'a1'}, {group: 'b', value: 'b1'},
        {group: 'a', value: 'a2'}, {group: 'a', value: 'a3'},
        {group: 'a', get value() { tailReads++; return 'a4'; }},
        {group: 'c', value: 'c1'},
    ];
    assert.deepEqual(fileFirstRoundRobin(entries, 4), ['a1', 'b1', 'c1', 'a2']);
    assert.equal(tailReads, 0);
    assert.deepEqual(fileFirstRoundRobin(entries), ['a1', 'b1', 'c1', 'a2', 'a3', 'a4']);
    assert.equal(tailReads, 1);
});

test('ask lists each document once before repeating a second section of it', (t) => {
    const section = (n) => `## Telemetry queue part ${n}\n\n` +
        'The telemetry queue gate drops events before they are queued.\n'.repeat(70);
    const files = { 'README.md': `# Guide\n\n${[1, 2, 3, 4].map(section).join('\n')}` };
    for (let i = 0; i < 4; i++)
        files[`src/telemetry${i}.js`] = `export function telemetryQueueGate${i}(event) { return queueEvent${i}(event); }\n` +
            `function queueEvent${i}(event) { return event; }\n`;
    const root = repo(t, files);
    grafly(root, 'build');
    const hits = ranked(grafly(root, 'ask', 'where does the telemetry queue gate drop events', '--limit', '6'));
    assert.equal(hits.filter((line) => line.includes('README.md')).length, 1, hits.join('\n'));
    assert.equal(hits.length, 6, hits.join('\n'));
});

test('ask ranks an implementation above its own declaration file unless declarations are asked for', (t) => {
    const body = 'export function flushQueue(events) {\n  return events.filter(Boolean);\n}\n';
    const root = repo(t, {
        'lib/queue.js': body,
        // Declarations repeat the names with richer prose, which used to outrank the code.
        'lib/queue.d.ts': '/** Queue events are flushed: flush queue events, queue flushed events. */\n' +
            'export declare function flushQueue(events: unknown[]): unknown[];\n' +
            '/** How queue events are flushed and which queue events flush. */\n' +
            'export declare const flushQueueEvents: number;\nexport declare const queueEventsFlushed: number;\n',
        'lib/other.js': 'export function unrelated() { return 1; }\n',
    });
    grafly(root, 'build');
    const order = (out) => {
        const lines = ranked(out);
        return [lines.findIndex((l) => l.includes('lib/queue.js')), lines.findIndex((l) => l.includes('lib/queue.d.ts'))];
    };
    const [impl, decl] = order(grafly(root, 'ask', 'how are queue events flushed'));
    assert.ok(impl >= 0 && (decl < 0 || impl < decl), `implementation ${impl}, declaration ${decl}`);
    const [, wanted] = order(grafly(root, 'ask', 'flush queue events type declarations'));
    assert.ok(wanted >= 0, 'an explicit declaration query keeps the declaration file');
});
