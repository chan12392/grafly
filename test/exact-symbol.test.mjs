import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { ask, formatAsk, formatSkeleton } from '../dist/ask/ask.js';
import { federateAsk, federateGrep } from '../dist/graph/workspace.js';
import { writeGraph } from '../dist/graph/write.js';
import { writeAskIndex } from '../dist/ask/index-file.js';
import { definitionFileSymbol, prependExactHits, queryIdentifiers } from '../dist/ask/exact-symbol.js';
import { relevantRetrieval } from '../dist/claude/format.js';

function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), 'grafly-exact-'));
    t.after(() => {
        assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep));
        rmSync(root, { recursive: true, force: true });
    });
    return root;
}
function node(name, path = 'src/state.js', line = 1, extra = {}) {
    return { id: `${path}:${name}:${line}`, name, kind: 'function', path,
        span: `L${line}-L${line}`, signature: `function ${name}()`, ...extra };
}
function build(root, nodes, { sidecar = true, edges = [], scopes } = {}) {
    const graph = { version: 1, nodes, edges, meta: { ...(scopes ? { scopes } : {}) } };
    const out = join(root, 'grafly');
    if (sidecar) writeAskIndex(out, graph);
    writeGraph(graph, out);
    for (const n of nodes) {
        const p = join(root, n.path);
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, 'export function fixture() {}\n'.repeat(100));
    }
}
function collisions() {
    return Array.from({ length: 32 }, (_, i) => node(`writeSessionCache${i}`,
        `src/cache${i}.js`, 1, { summary: 'persist session cache storage write session' }));
}
const query = 'Where does writeSession persist the session cache?';

test('bounded exact hits skip duplicates and stop at the last requested hit', () => {
    const first = { kind: 'symbol', pointer: 'state.js:1', title: 'writeSession' };
    const second = { ...first, pointer: 'state.js:3' };
    const ranked = [first, second];
    Object.defineProperty(ranked, 2, { get() { assert.fail('read past result limit'); } });
    assert.deepEqual(prependExactHits([first], ranked, 2), [first, second]);
});

for (const sidecar of [true, false]) {
    test(`exact definition survives truncation and file ranking (sidecar=${sidecar})`, (t) => {
        const root = fixture(t);
        build(root, [node('writeSession'), ...collisions()], { sidecar });
        for (const opts of [{}, { fileTopLock: false }, { fileFirst: false }, { graphRank: false }]) {
            const result = ask(root, query, { ...opts, limit: 1 });
            assert.equal(result.hits[0].title, 'writeSession · function');
            assert.equal(result.hits[0].exactSymbol, true);
        }
    });
}

for (const name of ['write_session', 'SessionStore', 'SESSION_CACHE', '$session', 'q', 'get']) {
    test(`explicit identifier ${name} resolves even with no lexical tokens`, (t) => {
        const root = fixture(t);
        build(root, [node(name), ...collisions()]);
        for (const text of [name, `Explain \`${name}\``, `Locate ${name}()`]) {
            const r = ask(root, text, { limit: 1 });
            assert.equal(r.mode, 'lexical');
            assert.equal(r.hits[0].title, `${name} · function`);
            assert.equal(r.hits[0].exactSymbol, true);
        }
    });
}

test('natural prose and paths do not opt into exact-symbol promotion', () => {
    for (const text of ['Where is the session cache?', 'Write the session cache',
        'How does authentication work?', 'src/writeSession.js', 'my-writeSession-file', '9writeSession'])
        assert.deepEqual([...queryIdentifiers(text)], [], text);
    assert.deepEqual([...queryIdentifiers('writeSession은 어디에 저장해?')], ['writeSession']);
});

test('sentence punctuation still locates the complete identifier', (t) => {
    const root = fixture(t);
    build(root, [node('writeSession'), ...collisions()]);
    for (const query of ['Explain writeSession.', 'Explain writeSession!', 'Explain writeSession?'])
        assert.equal(ask(root, query, { limit: 1 }).hits[0].exactSymbol, true);
});

test('a dotted path cannot promote its qualified symbol prefix', (t) => {
    const root = fixture(t);
    build(root, [node('Cache.get'), node('writeSession')]);
    for (const query of ['Cache.get.js/helpers.ts', 'Explain writeSession.persist-local'])
        assert.ok(ask(root, query).hits.every(hit => !hit.exactSymbol), query);
    assert.equal(ask(root, 'Explain Cache.get.').hits[0].exactSymbol, true);
});

test('long exact requests pass the prompt gate but retain per-session novelty', (t) => {
    const root = fixture(t);
    build(root, [node('writeSession'), ...collisions()]);
    const query = 'writeSession zebra apricot glacier telescope zirconium nebula ' +
        'orchestra marshmallow giraffe volcano penguin sapphire accordion oxygen';
    const r = ask(root, query, { limit: 3 });
    assert.ok(r.coverageStrong < 0.1 && r.coverage < 0.5, 'fixture must exercise the weak coverage gate');
    const session = {};
    assert.match(relevantRetrieval(r, session), /writeSession/);
    assert.equal(relevantRetrieval(r, session), null);
});

test('prefix collisions, file names, body mentions and different case are not exact', (t) => {
    const root = fixture(t);
    build(root, [node('writeSessionExtra'), node('writesession'),
        node('writeSession', 'writeSession.js', 1, { kind: 'file' }),
        node('writeCache', 'src/cache.js', 1, { summary: 'calls writeSession' })]);
    assert.equal(ask(root, query).hits.some((hit) => hit.exactSymbol), false);
});

test('qualified names preserve the named owner, unqualified names find qualified definitions', (t) => {
    const root = fixture(t);
    build(root, [node('Cache.get'), node('Other.get', 'src/other.js'), node('get', 'src/get.js')]);
    const exact = ask(root, 'Explain Cache.get').hits.filter((h) => h.exactSymbol);
    assert.deepEqual(exact.map((h) => h.title), ['Cache.get · function']);
    assert.equal(ask(root, '`get`').hits.filter((h) => h.exactSymbol).length, 3);
});

test('exact secondary spans and multiple identifiers appear once with source', (t) => {
    const root = fixture(t);
    build(root, [node('writeSession', 'src/state.js', 2), node('readSession', 'src/state.js', 3),
        node('writeSessionCache', 'src/state.js', 1, { summary: 'persist session cache' }), ...collisions()]);
    const r = ask(root, 'Compare writeSession and readSession', { limit: 3, source: true });
    assert.deepEqual(new Set(r.hits.slice(0, 2).map((h) => h.title)),
        new Set(['writeSession · function', 'readSession · function']));
    assert.ok(r.hits[0].code.includes('fixture'));
    assert.equal(new Set(r.hits.map((h) => h.pointer)).size, r.hits.length);
});

test('in-prefix filtering applies before exact matching in a multi-scope graph', (t) => {
    const root = fixture(t);
    build(root, [node('writeSession', 'backend/state.js'), node('writeSession', 'frontend/state.js'),
        ...collisions()], { scopes: [{ prefix: 'backend', label: 'backend', markers: [] },
            { prefix: 'frontend', label: 'frontend', markers: [] }, { prefix: '', label: '', markers: [] }] });
    const r = ask(root, query, { in: 'backend', limit: 3 });
    assert.equal(r.hits[0].pointer, 'backend/state.js:L1-L1');
    assert.ok(r.hits.every((h) => h.pointer.startsWith('backend/')));
});

test('structural callers keep the neighbour instead of promoting the subject', (t) => {
    const root = fixture(t);
    const target = node('writeSession');
    const caller = node('saveChanges', 'src/save.js');
    build(root, [target, caller], { edges: [{ source: caller.id, target: target.id, relation: 'calls' }] });
    const r = ask(root, 'who calls writeSession');
    assert.equal(r.mode, 'structural');
    assert.equal(r.hits[0].title, 'saveChanges');
    assert.equal(r.hits[0].symbolId, caller.id);
    assert.match(formatAsk(r), /function saveChanges src\/save\.js:L1-L1 \(calls\)/);
    assert.equal(r.hits.some((h) => h.exactSymbol), false);
});

test('structural limits retain late callers and stable ties across distinct relations', (t) => {
    const root = fixture(t);
    const target = node('writeSession');
    const callers = ['z', 'y', 'a', 'a', 'b', 'c'].map((p, i) =>
        node('caller' + i, p + '.js', 1, { id: 'callsite' + i }));
    const edges = callers.map(n => ({ source: n.id, target: target.id, relation: 'calls' }));
    edges.push(edges[2], { ...edges[2], relation: 'references' });
    build(root, [target, ...callers], { edges });
    const ordered = ['caller2:calls', 'caller2:references', 'caller3:calls', 'caller4:calls',
        'caller5:calls', 'caller1:calls', 'caller0:calls'];
    for (const limit of [1, 2, 3, 0, -1, 1.5, Infinity]) {
        const result = ask(root, 'who calls writeSession', { limit });
        assert.equal(result.mode, 'structural');
        assert.deepEqual(result.hits.map(h => h.title + ':' + h.relation), ordered.slice(0, limit));
    }
});

test('name lookup previews one resolved call per direction within the selected scope', (t) => {
    const root = fixture(t);
    const target = node('writeSession'), caller = node('saveChanges', 'src/save.js');
    const callee = node('flush', 'src/flush.js'), outside = node('other', 'test/setup.js');
    const edges = [
        { source: outside.id, target: target.id, relation: 'calls' },
        { source: target.id, target: outside.id, relation: 'references' },
        { source: target.id, target: 'missing', relation: 'calls' },
        { source: caller.id, target: target.id, relation: 'calls' },
        { source: target.id, target: callee.id, relation: 'calls' },
    ];
    build(root, [target, caller, callee, outside], { edges });
    const r = ask(root, 'writeSession', { limit: 1, in: 'src' });
    assert.equal(r.hits.length, 1);
    assert.equal(r.hits[0].symbolId, target.id);
    assert.match(formatAsk(r), /writeSession · function src\/state\.js:L1-L1 ← saveChanges → flush/);
});

test('source spans from the same file share one read per ask and see subsequent edits', (t) => {
    const root = fixture(t);
    const target = node('writeSession');
    const callers = [1, 2, 3].map(i => node('save' + i, 'src/save.js', i));
    callers[2].span = 'L3-L150';
    build(root, [target, ...callers], { edges: callers.map(n => ({
        source: n.id, target: target.id, relation: 'calls',
    })) });
    const path = join(root, 'src/save.js');
    const read = fs.readFileSync;
    let reads = 0;
    fs.readFileSync = function (file, ...args) {
        if (file === path) reads++;
        return read.call(this, file, ...args);
    };
    syncBuiltinESMExports();
    try {
        for (const prefix of ['before', 'after']) {
            const lines = Array.from({ length: 150 }, (_, i) => prefix + (i + 1));
            writeFileSync(path, '\ufeff' + lines.join('\r\n'), 'utf16le');
            reads = 0;
            const { hits } = ask(root, 'who calls writeSession', { source: true });
            assert.deepEqual(hits.map(h => h.code), [lines[0], lines[1],
                [...lines.slice(2, 82), '… (+68 more lines; open src/save.js:L3-L150)'].join('\n')]);
            assert.equal(reads, 1);
        }
    } finally {
        fs.readFileSync = read;
        syncBuiltinESMExports();
    }
});

test('file results display their extent and retain the whole-file pointer', (t) => {
    const root = fixture(t);
    build(root, [node('cache.js', 'src/cache.js', 1, { kind: 'file', span: 'L1-L80' })]);
    const r = ask(root, 'cache');
    assert.equal(r.hits[0].pointer, 'src/cache.js');
    assert.match(formatAsk(r), /cache\.js · file src\/cache\.js:L1-L80/);
});

test('production definitions lead same-name tests; an explicit test query keeps tests eligible', (t) => {
    const root = fixture(t);
    build(root, [node('writeSession', 'test/state.test.js', 1, { summary: 'persist session cache' }),
        node('writeSession')]);
    assert.equal(ask(root, query).hits[0].pointer, 'src/state.js:L1-L1');
    assert.ok(ask(root, 'Tests for writeSession').hits.some((h) => h.pointer.startsWith('test/')));
});

for (const fileTopLock of [true, false]) {
    test(`workspace keeps exact evidence across ten repos (fileTopLock=${fileTopLock})`, (t) => {
        const root = fixture(t);
        const children = Array.from({ length: 9 }, (_, i) => `a${i}`).concat('z-target');
        for (const child of children)
            build(join(root, child), child === 'z-target' ? [node('writeSession'), ...collisions()] : collisions());
        mkdirSync(join(root, 'grafly'), { recursive: true });
        writeFileSync(join(root, 'grafly/workspace.json'), JSON.stringify({ version: 1, children }));
        for (const text of [query, 'writeSession zebra apricot glacier telescope zirconium nebula']) {
            const r = federateAsk(root, undefined, text, { limit: 3, fileTopLock, source: true });
            assert.equal(r.hits[0].pointer, 'z-target/src/state.js:L1-L1');
            assert.equal(r.hits[0].exactSymbol, true);
            assert.ok(r.hits[0].code.includes('fixture'));
            assert.ok(r.scopes.federated.includes('z-target'));
            assert.equal(r.scopes.alsoMatched.some((s) => s.scope === 'z-target'), false);
            assert.equal(new Set(r.hits.map((h) => h.pointer)).size, r.hits.length);
        }
        const scoped = federateAsk(root, undefined, query, { in: 'a0', fileTopLock });
        assert.equal(scoped.hits.some((h) => h.exactSymbol), false);
    });
}
test('file-only queries compact one indexed declaration and preserve ambiguous or incomplete evidence', (t) => {
    const root = fixture(t);
    build(root, [node('format'), node('Formatter'), node('render', 'src/one.js'),
        node('render', 'src/two.js'), node('formatText', 'src/other.js')]);
    const source = join(root, 'src/state.js');
    writeFileSync(source, 'export function format() {}\n');
    for (const query of ['Which source file defines format? Return just the relative file path.',
        'Where is `format` defined?', 'format 함수가 정의된 파일만 알려줘']) {
        const result = ask(root, query, { limit: 3 });
        const session = {};
        assert.equal(relevantRetrieval(result, session, 3, root), '[grafly] Definition file: src/state.js\nSource line 1: export function format() {}');
        assert.deepEqual(session.injectedPointers, ['src/state.js:L1-L1']);
        assert.equal(relevantRetrieval(result, session, 3, root), null);
    }
    for (const query of ['Which file defines render?', 'Which file defines missing_name?',
        'Which file defines format? Also explain it.']) {
        const output = relevantRetrieval(ask(root, query, { limit: 3 }), {}, 3, root) ?? '';
        assert.doesNotMatch(output, /Definition file:/);
        if (query.includes('render')) {
            assert.match(output, /src\/one.js/);
            assert.match(output, /src\/two.js/);
        }
    }
    writeFileSync(source, 'export function formatText() {}\n');
    assert.doesNotMatch(relevantRetrieval(ask(root, 'Which file defines format?'), {}, 3, root), /Definition file:/);
    const stale = ask(root, 'Which file defines format?', { limit: 3 });
    const unsafePointer = { ...stale.hits[0], pointer: '../outside.py:L1-L2' };
    const unsafe = { ...stale, hits: [unsafePointer, ...stale.hits.slice(1)] };
    assert.doesNotMatch(relevantRetrieval(unsafe, {}, 3, root), /Definition file:/);
    const truncated = ask(root, 'Which file defines render?', { limit: 1 });
    assert.doesNotMatch(relevantRetrieval(truncated, {}), /Definition file:/);
});

test('definition-only requests spend result slots on exact names across projects', t => {
    const root = fixture(t);
    mkdirSync(join(root, '.grafly'));
    writeFileSync(join(root, '.grafly/workspace.json'), JSON.stringify({ version: 1, children: ['api', 'web'] }));
    for (const child of ['api', 'web'])
        build(join(root, child), [node('flush'), node('flushCache', 'src/cache.js')]);
    const query = 'Where is the definition of flush?';
    assert.deepEqual(ask(join(root, 'api'), query).hits.map(h => h.title), ['flush · function']);
    for (const fileTopLock of [true, false]) {
        const hits = federateAsk(root, undefined, query, { fileTopLock }).hits;
        assert.deepEqual(hits.map(h => h.pointer), ['api/src/state.js:L1-L1', 'web/src/state.js:L1-L1']);
    }
    assert.equal(definitionFileSymbol('Where is the definition of it?'), null);
    assert.equal(definitionFileSymbol(query + ' Explain its callers.'), null);
    assert.ok(ask(join(root, 'api'), 'How does flushCache use flush?').hits.length > 1);
});

test('workspace grep ranks a definition above references in an earlier child', t => {
    const root = fixture(t);
    mkdirSync(join(root, '.grafly'));
    writeFileSync(join(root, '.grafly/workspace.json'), JSON.stringify({ version: 1, children: ['a', 'z'] }));
    for (const [child, name, text] of [['a', 'client', 'flush();'], ['z', 'flush', 'function flush() {}']]) {
        const path = 'source.js';
        build(join(root, child), [node(path, path, 1, { id: path, kind: 'file' }), node(name, path)]);
        writeFileSync(join(root, child, path), text);
    }
    const { groups, totalHits } = federateGrep(root, undefined, 'flush', { fixed: true }).result;
    assert.deepEqual(groups.map(g => g.path), ['z/source.js', 'a/source.js']);
    assert.equal(totalHits, 2);
});

test('skeleton prints a signature that names its kind and symbol once', () => {
    const text = formatSkeleton({ file: 'a.js', entries: [
        { name: 'load', kind: 'function', span: 'L1-L3', signature: 'async function load(path)' },
        { name: 'parse', kind: 'function', span: 'L5-L5', signature: 'parse = (s)' },
        { name: 'Cache.get', kind: 'method', span: 'L7-L9', signature: 'get(key)' },
        { name: 'Cache', kind: 'class', span: 'L6-L10' }] });
    assert.equal(text, 'grafly skeleton — a.js\n- L1-L3  async function load(path)\n' +
        '- L5-L5  function parse  parse = (s)\n- L7-L9  method Cache.get  get(key)\n- L6-L10  class Cache\n');
});

test('skeleton keeps the name when the signature only mentions it as a parameter', () => {
    for (const name of ['left', 'rght']) {
        const text = formatSkeleton({ file: 'api.R', entries: [
            { name, kind: 'function', span: 'L1-L1', signature: 'function(left, rght)' }] });
        assert.match(text, new RegExp(`- L1-L1  function ${name}  function\\(left, rght\\)`));
    }
});

test('pronouns and articles are never the symbol of a definition-file question', () => {
    for (const text of ['Where is it defined?', 'which file defines this', 'Where is that defined?',
        'where is the defined', 'Which file defines IT? Return only the path.', 'it 정의된 파일',
        'which file defines a'])
        assert.equal(definitionFileSymbol(text), null, text);
    for (const [text, name] of [['Where is format defined?', 'format'], ['which file defines it2', 'it2'],
        ['Where is self defined?', 'self'], ['which file defines foo.it', 'foo.it'],
        ['Which file defines A?', 'A'], ['Where is I defined?', 'I']])
        assert.equal(definitionFileSymbol(text), name, text);
    assert.deepEqual([...queryIdentifiers('Where is it defined?')], []);
    assert.deepEqual([...queryIdentifiers('Where is `it` defined?')], ['it']);
});

test('file-only queries verify declarations per language and reject look-alike call lines', (t) => {
    const root = fixture(t);
    const cases = [
        ['load', 'src/load.js', 'export const load = async (path) => {', true],
        ['render', 'src/view.ts', '  async render(items: Item[]): Promise<void> {', true],
        ['open', 'src/lib.rs', 'pub fn open(path: &str) -> Index {', true],
        ['Handle', 'src/server.go', 'func (s *Server) Handle(w http.ResponseWriter) {', true],
        ['Engine', 'src/engine.d.ts', 'export declare class Engine {', true],
        // The index still points here, but the definition moved and a call took its line.
        ['configure', 'src/Setup.kt', 'configure(3) {', false],
        ['weight', 'src/table.py', '    weight(1): "light",', false],
        ['describe', 'src/spec.js', 'describe(function () {', false],
    ];
    build(root, cases.map(([name, path]) => node(name, path)));
    for (const [name, path, line, verified] of cases) {
        writeFileSync(join(root, path), line + '\n');
        const output = relevantRetrieval(ask(root, `Which file defines ${name}?`, { limit: 3 }), {}, 3, root) ?? '';
        if (verified) assert.equal(output, `[grafly] Definition file: ${path}\nSource line 1: ${line.trim()}`);
        else assert.doesNotMatch(output, /Definition file:/, name);
    }
});
