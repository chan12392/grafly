import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { rulesCachePath, writeLink, writeRulesCache } from '../dist/brain/link.js';
import { checkCandidates } from '../dist/brain/check-candidates.js';

function fixture(t) {
    const repo = mkdtempSync(join(tmpdir(), 'grafly-check-candidates-'));
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    return repo;
}

test('only concrete off switches, forbidden paths and numeric bounds get test suggestions', t => {
    const repo = fixture(t);
    const rules = [
        'Keep telemetry disabled unless APP_REPORTS is set.',
        'When APP_REDUCE=0, stream raw output.',
        'Never write to `cache/private.json`.',
        'Cap archives at 20 MiB.',
        'MAX_RETRIES must equal 3.',
        'APP_AUDIT is off by default.',
        'Never edit .env.local.',
        'Cap archives near 20 MiB.',
        'Prefer bounded output.',
        'Use APP_REPORTS when configuring the client.',
        'Avoid loading the cache/private.json module on cold starts.',
        'Use EXAMPLE_MODE=1 in demonstrations.',
    ].map(rule => ({ rule }));
    const nested = join(repo, 'test', 'nested');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, 'cache.test.mjs'), "assert.equal(existsSync('cache/private.json'), false);");
    writeFileSync(join(nested, 'limit.js'), "assert.equal(MAX_RETRIES, 3);");
    writeFileSync(join(repo, 'test', 'aaa.test.mjs'), [
        "const setup = { APP_AUDIT: true };",
        "// assert.equal(APP_AUDIT, false);",
        "assert.equal(process.env.APP_REPORTS_EXAMPLE, undefined);",
        "assert.equal(process.env.APP_REPORTS, undefined);",
        "assert.equal(MAX_RETRIES, 3.5);",
        "assert.equal(existsSync('cache/private.json.bak'), false);",
        "test('120 MiB fixtures', () => {});",
    ].join('\n'));
    writeFileSync(join(nested, 'gate.test.mjs'), "test('APP_REPORTS stays off by default', () => {});");
    writeFileSync(join(nested, 'secrets.test.mjs'), "assert.equal(existsSync('.env.local'), false);");
    const suggestions = checkCandidates(repo, rules);
    assert.deepEqual(suggestions.map(row => row.rule), rules.slice(0, 7).map(row => row.rule));
    assert.deepEqual(suggestions.map(row => row.suggestedTest), [
        'test/nested/gate.test.mjs', 'test/', 'test/nested/cache.test.mjs',
        'test/', 'test/nested/limit.js', 'test/', 'test/nested/secrets.test.mjs',
    ]);
});

test('brain status presents the same candidates without a graph or test directory and preserves the cache', t => {
    const repo = fixture(t);
    const link = { brainId: 'local-test', local: true, token: 'local-only' };
    writeLink(repo, link);
    const rule = 'Do not commit secrets.json.';
    writeRulesCache(repo, { brainId: link.brainId, fetchedAt: 1, rules: [{ ruleId: 'r1', rule, symbol: '', fingerprint: '' }] }, link);
    const cache = rulesCachePath(repo);
    const before = readFileSync(cache);
    const cli = fileURLToPath(new URL('../dist/entry.js', import.meta.url));
    const status = (...args) => {
        const result = spawnSync(process.execPath, [cli, 'brain', 'status', repo, ...args], {
            cwd: repo, encoding: 'utf8', windowsHide: true,
            env: { ...process.env, HOME: repo, USERPROFILE: repo, GRAFLY_NO_DAEMON: '1', DO_NOT_TRACK: '1' },
        });
        assert.equal(result.status, 0, result.stderr);
        return result;
    };
    assert.deepEqual(JSON.parse(status('--json').stdout).checkCandidates, [{ rule, suggestedTest: 'test/' }]);
    assert.match(status().stderr, /1 check candidate\(s\):\s+- Do not commit secrets\.json\.\s+suggested test location: test\//);
    assert.deepEqual(readFileSync(cache), before);
    assert.ok(!readdirSync(repo).includes('test'));
});
