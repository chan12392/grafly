import test from 'node:test';
import assert from 'node:assert/strict';
import { fuseScopes, combineComparableScopes, RRF_K } from '../dist/ask/fuse.js';

for (const fuse of [fuseScopes, combineComparableScopes]) {
    test(`${fuse.name}: empty and lone-scope inputs pass through`, () => {
        assert.deepEqual(fuse([{ id: 'x', scope: 'a', score: 0 }]), { ranked: [], federated: [], alsoMatched: [] });
        assert.deepEqual(fuse([{ id: 'x', scope: 'a', score: 0.3 }, { id: 'y', scope: 'a', score: 0.9 }]), {
            ranked: [{ id: 'y', scope: 'a', score: 0.9 }, { id: 'x', scope: 'a', score: 0.3 }], federated: ['a'], alsoMatched: [],
        });
    });
    test(`${fuse.name}: weak scopes fall below the gate`, () => {
        const r = fuse([{ id: 'a1', scope: 'a', score: 1 }, { id: 'b1', scope: 'b', score: 0.5 }, { id: 'c1', scope: 'c', score: 0.1 }]);
        assert.deepEqual(r.federated, ['a', 'b']);
        assert.deepEqual(r.alsoMatched, [{ scope: 'c', bestId: 'c1' }]);
        assert.equal(r.ranked[0].score, 1);
        assert.ok(r.ranked.every(h => h.scope !== 'c'));
    });
}

test('fuseScopes sums reciprocal ranks and keeps the best-ranked scope', () => {
    const r = fuseScopes([
        { id: 'shared', scope: 'a', score: 0.4 }, { id: 'a1', scope: 'a', score: 0.9 },
        { id: 'shared', scope: 'b', score: 0.8 }, { id: 'b1', scope: 'b', score: 0.7 },
    ]);
    const top = r.ranked[0];
    assert.equal(top.id, 'shared');
    assert.equal(top.scope, 'b');
    const expectA1 = (1 / (RRF_K + 1)) / (1 / (RRF_K + 2) + 1 / (RRF_K + 1));
    assert.ok(Math.abs(r.ranked.find(h => h.id === 'a1').score - expectA1) < 1e-12);
});

test('combineComparableScopes orders by shared-scale score', () => {
    const r = combineComparableScopes([{ id: 'a1', scope: 'a', score: 0.4 }, { id: 'b1', scope: 'b', score: 0.8 }, { id: 'b2', scope: 'b', score: 0.2 }]);
    assert.deepEqual(r.ranked.map(h => [h.id, h.score]), [['b1', 1], ['a1', 0.5], ['b2', 0.25]]);
});
