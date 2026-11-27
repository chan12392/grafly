import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { blastIsNew, contextKey, forgetShown } from '../dist/claude/hooks.js';
import { readSession, writeSession } from '../dist/claude/state.js';

const repo = fileURLToPath(new URL('..', import.meta.url));
const fixture = () => mkdtempSync(join(tmpdir(), 'grafly-blast-'));

test('an unchanged blast radius is shown once per session until the context is compacted or it ages out', () => {
    const root = fixture();
    const minute = 60_000;
    assert.equal(blastIsNew(root, 's1', 'radius A', 0), true);
    assert.equal(blastIsNew(root, 's1', 'radius A', minute), false);
    assert.equal(blastIsNew(root, 's1', 'radius B', minute), true, 'a changed radius shows');
    assert.equal(blastIsNew(root, 's2', 'radius A', minute), true, 'another session has its own context');
    assert.equal(blastIsNew(root, undefined, 'radius A', minute), true, 'no session to remember in');
    assert.equal(blastIsNew(root, undefined, 'radius A', minute), true);
    forgetShown(root, 's1');
    assert.equal(blastIsNew(root, 's1', 'radius A', 2 * minute), true, 'compaction removed the earlier copy');
    assert.equal(blastIsNew(root, 's1', 'radius A', 16 * minute), false);
    assert.equal(blastIsNew(root, 's1', 'radius A', 18 * minute), true, 'aged out');
});

test('a subagent remembers its blast radii apart from its parent session', () => {
    assert.equal(contextKey({ session_id: 's1' }), 's1');
    assert.match(contextKey({ session_id: 's1', agent_id: 'a/7' }), /^s1--[0-9a-f]{16}$/);
    assert.notEqual(contextKey({ session_id: 's1', agent_id: 'a/7' }), contextKey({ session_id: 's1', agent_id: 'a7' }));
    assert.equal(contextKey({ thread_id: 't1' }), 't1');
    const root = fixture();
    assert.equal(blastIsNew(root, contextKey({ session_id: 's1' }), 'radius A', 0), true);
    assert.equal(blastIsNew(root, contextKey({ session_id: 's1', agent_id: 'x' }), 'radius A', 0), true);
    assert.equal(blastIsNew(root, contextKey({ session_id: 's1', agent_id: 'y' }), 'radius A', 0), true);
    assert.equal(blastIsNew(root, contextKey({ session_id: 's1', agent_id: 'x' }), 'radius A', 1), false);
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
    const edit = (session_id) => node(['--input-type=module', '-e', `const m = await import(${JSON.stringify(hooks)}); await m.main('post-edit');`],
        { GRAFLY_TEST_STDIN: JSON.stringify({ cwd: root, session_id, tool_input: { file_path: join(root, 'src/a.js') } }) }).stdout;
    const first = edit('one');
    assert.match(JSON.parse(first).hookSpecificOutput.additionalContext, /blast radius for a\.js[\s\S]*mean/);
    assert.equal(edit('one'), '');
    assert.equal(edit('two'), first);
});
