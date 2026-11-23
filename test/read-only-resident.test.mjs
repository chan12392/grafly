import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { packageRoot, searchEndpoint, tryResidentSearch } from '../dist/search/client.js';
import { codeStamp } from '../dist/util/code-stamp.js';

function fakeResident(t) {
    const home = mkdtempSync(join(tmpdir(), 'grafly-resident-ipc-'));
    const previous = process.env.GRAFLY_SEARCH_HOME;
    process.env.GRAFLY_SEARCH_HOME = home;
    const served = { requests: 0 };
    const server = createServer(socket => {
        served.requests++;
        socket.end(JSON.stringify({ stdout: '', stderr: '', exitCode: 0 }) + '\n');
    });
    server.listen(searchEndpoint());
    t.after(() => {
        server.close();
        if (previous === undefined) delete process.env.GRAFLY_SEARCH_HOME;
        else process.env.GRAFLY_SEARCH_HOME = previous;
        assert.equal(dirname(resolve(home)), resolve(tmpdir()));
        rmSync(home, { recursive: true, force: true });
    });
    return { home, served, listening: once(server, 'listening') };
}

test('a resident running code from before an upgrade is restarted, never asked', async t => {
    const { home, served, listening } = fakeResident(t);
    await listening;
    let restarts = 0;
    const restart = () => { restarts++; };
    const state = extra => writeFileSync(join(home, 'state.json'), JSON.stringify({
        protocol: 1, token: 't', pid: process.pid, packageRoot, commands: ['ask', 'grep'], features: ['read-only'], ...extra }));

    for (const stale of [{}, { code: 'stale-code' }]) {   // a pre-stamp service has no code at all
        state(stale);
        assert.equal(await tryResidentSearch(['ask', 'symbol', '.'], { restart }), false);
    }
    assert.equal(served.requests, 0);
    assert.equal(restarts, 2);

    state({ code: codeStamp() });
    assert.equal(await tryResidentSearch(['ask', 'symbol', '.'], { restart }), true);
    assert.equal(served.requests, 1);
    assert.equal(restarts, 2);

    // A service from another installation is not ours to restart.
    state({ packageRoot: join(packageRoot, 'elsewhere'), code: 'other' });
    assert.equal(await tryResidentSearch(['ask', 'symbol', '.'], { restart }), false);
    assert.equal(restarts, 2);
    process.exitCode = 0;
});

test('read-only requests skip a resident service that does not advertise read-only', async t => {
    const home = mkdtempSync(join(tmpdir(), 'grafly-readonly-ipc-'));
    const previous = process.env.GRAFLY_SEARCH_HOME;
    process.env.GRAFLY_SEARCH_HOME = home;
    let requests = 0;
    const server = createServer(socket => {
        requests++;
        socket.end(JSON.stringify({ stdout: '', stderr: '', exitCode: 0 }) + '\n');
    });
    server.listen(searchEndpoint());
    await once(server, 'listening');
    t.after(() => {
        server.close();
        if (previous === undefined) delete process.env.GRAFLY_SEARCH_HOME;
        else process.env.GRAFLY_SEARCH_HOME = previous;
        assert.equal(dirname(resolve(home)), resolve(tmpdir()));
        rmSync(home, { recursive: true, force: true });
    });
    const state = features => writeFileSync(join(home, 'state.json'), JSON.stringify({
        protocol: 1, token: 't', pid: process.pid, packageRoot, code: codeStamp(), commands: ['ask', 'grep'], ...(features ? { features } : {}) }));

    state(null);
    assert.equal(await tryResidentSearch(['ask', 'symbol', '.', '--read-only']), false);
    assert.equal(requests, 0);
    assert.equal(await tryResidentSearch(['grep', 'symbol', '.']), true);  // ordinary requests still use it
    assert.equal(requests, 1);

    state(['read-only']);
    assert.equal(await tryResidentSearch(['ask', 'symbol', '.', '--read-only']), true);
    assert.equal(requests, 2);

    // A read-only build is never delivered, even to a service that runs builds and knows read-only.
    writeFileSync(join(home, 'state.json'), JSON.stringify({ protocol: 1, token: 't', pid: process.pid, packageRoot,
        code: codeStamp(), commands: ['ask', 'grep', 'build'], features: ['read-only'] }));
    assert.equal(await tryResidentSearch(['--read-only', 'build', '.']), false);
    assert.equal(await tryResidentSearch(['build', '.', '--read-only']), false);
    assert.equal(requests, 2);
    assert.equal(await tryResidentSearch(['build', '.']), true);  // control
    assert.equal(requests, 3);
    process.exitCode = 0;
});
