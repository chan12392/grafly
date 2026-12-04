import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { blastIsNew, blastKey, contextKey, forgetShown } from '../dist/claude/hooks.js';
import { readSession, writeSession } from '../dist/claude/state.js';

const repo = fileURLToPath(new URL('..', import.meta.url));
const fixture = () => mkdtempSync(join(tmpdir(), 'grafly-blast-'));

test('a file\'s blast radius is shown once per session until its dependents change or the context is compacted', () => {
    const root = fixture();
    assert.equal(blastIsNew(root, 's1', 'src/a.js', 'deps1'), true);
    assert.equal(blastIsNew(root, 's1', 'src/a.js', 'deps1'), false);
    assert.equal(blastIsNew(root, 's1', 'src/b.js', 'deps1'), true, 'another file shows');
    assert.equal(blastIsNew(root, 's1', 'src/a.js', 'deps2'), true, 'changed dependents show again');
    assert.equal(blastIsNew(root, 's1', 'src/a.js', 'deps2'), false);
    assert.equal(blastIsNew(root, 's2', 'src/a.js', 'deps2'), true, 'another session has its own context');
    assert.equal(blastIsNew(root, undefined, 'src/a.js', 'deps2'), true, 'no session to remember in');
    assert.equal(blastIsNew(root, undefined, 'src/a.js', 'deps2'), true);
    forgetShown(root, 's1');
    assert.equal(blastIsNew(root, 's1', 'src/a.js', 'deps2'), true, 'compaction removed the earlier copy');
    assert.equal(blastIsNew(root, 's1', 'src/a.js', 'deps2'), false);
});

test('entries from the old digest scheme do not keep a radius out', () => {
    const root = fixture();
    writeSession(root, 's1', { ...readSession(root, 's1'), blastShown: { f3efd5550b2354ed: 1796325715334 } });
    assert.equal(blastIsNew(root, 's1', 'src/a.js', 'deps1'), true);
    assert.deepEqual(readSession(root, 's1').blastShown, { 'src/a.js': 'deps1' });
});

test('subagents share their parent session\'s blast-radius memory', () => {
    assert.equal(contextKey({ session_id: 's1' }), 's1');
    assert.equal(contextKey({ session_id: 's1', agent_id: 'a/7' }), 's1');
    assert.equal(contextKey({ thread_id: 't1' }), 't1');
    const root = fixture();
    assert.equal(blastIsNew(root, contextKey({ session_id: 's1' }), 'src/a.js', 'd'), true);
    assert.equal(blastIsNew(root, contextKey({ session_id: 's1', agent_id: 'x' }), 'src/a.js', 'd'), false);
});

test('the blast key ignores edge order and the checkout path, and follows dependent changes', () => {
    const nodes = [
        { id: 'f:a', kind: 'file', path: 'src/a.js' }, { id: 'fn:total', kind: 'function', path: 'src/a.js' },
        { id: 'fn:mean', kind: 'function', path: 'src/b.js' }, { id: 'fn:sum', kind: 'function', path: 'src/c.js' },
    ];
    const e1 = { source: 'fn:mean', target: 'fn:total', relation: 'calls' };
    const e2 = { source: 'fn:sum', target: 'fn:total', relation: 'calls' };
    const k = blastKey({ nodes, edges: [e1, e2] }, 'C:\\repo\\src\\a.js');
    assert.equal(k.file, 'src/a.js');
    assert.deepEqual(blastKey({ nodes, edges: [e2, e1, e1] }, '/wt/feature/src/a.js'), k);
    assert.notEqual(blastKey({ nodes, edges: [e1] }, '/repo/src/a.js').dependents, k.dependents);
});

test('compaction also lets earlier retrieval pointers be injected again', () => {
    const root = fixture();
    writeSession(root, 's1', { ...readSession(root, 's1'), injectedPointers: ['src/a.js:L1-L3'] });
    forgetShown(root, 's1');
    assert.deepEqual(readSession(root, 's1').injectedPointers, []);
});

test('the post-edit hook repeats a blast radius only for a new session', () => {
    const root = fixture();
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/a.js'), 'export function total(xs) {\n    return xs.length;\n}\n');
    writeFileSync(join(root, 'src/b.js'), "import { total } from './a.js';\nexport function mean(xs) {\n    return total(xs);\n}\n");
    const node = (args, env = {}) => spawnSync(process.execPath, args,
        { cwd: root, env: { ...process.env, ...env }, windowsHide: true, encoding: 'utf8' });
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: root, windowsHide: true }).status, 0);
    assert.equal(node([join(repo, 'dist/cli.js'), 'build', '.']).status, 0);
    const hooks = pathToFileURL(join(repo, 'dist/claude/hooks.js')).href;
    const edit = (session_id, extra = {}) => node(['--input-type=module', '-e', `const m = await import(${JSON.stringify(hooks)}); await m.main('post-edit');`],
        { GRAFLY_TEST_STDIN: JSON.stringify({ cwd: root, session_id, ...extra, tool_input: { file_path: join(root, 'src/a.js') } }) }).stdout;
    const first = edit('one');
    assert.match(JSON.parse(first).hookSpecificOutput.additionalContext, /blast radius for a\.js[\s\S]*mean/);
    assert.equal(edit('one'), '');
    assert.equal(edit('one', { agent_id: 'sub' }), '', 'a subagent of the session does not repeat it');
    assert.equal(edit('two'), first);
    writeFileSync(join(root, 'src/c.js'), "import { total } from './a.js';\nexport function sum(xs) {\n    return total(xs);\n}\n");
    assert.equal(node([join(repo, 'dist/cli.js'), 'build', '.']).status, 0);
    assert.match(JSON.parse(edit('one')).hookSpecificOutput.additionalContext, /sum \(c\.js\)/, 'a new dependent shows it again');
    assert.equal(edit('one'), '');
});
