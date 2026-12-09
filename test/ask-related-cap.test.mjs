import test from 'node:test';
import assert from 'node:assert/strict';
import { formatAsk } from '../dist/ask/ask.js';

const hit = (related) => ({ kind: 'document', title: 'GUIDE.md', pointer: 'docs/GUIDE.md:L1-L9', snippet: 'guide', related, score: 1 });

test('text ask output caps related pointers and says how many were left out', () => {
    const related = Array.from({ length: 10 }, (_, i) => `src/f${i}.js:L1-L2`);
    const text = formatAsk({ query: 'guide', mode: 'lexical', hits: [hit(related)] });
    const line = text.split('\n').find(l => l.includes('related:'));
    assert.match(line, /src\/f5\.js/);
    assert.doesNotMatch(line, /src\/f6\.js/);
    assert.match(line, /\(\+4 more; --json lists all\)/);
});

test('short related lists print whole', () => {
    const text = formatAsk({ query: 'guide', mode: 'lexical', hits: [hit(['a.js:L1-L2', 'b.js:L3-L4'])] });
    assert.match(text, /related: a\.js:L1-L2, b\.js:L3-L4\n/);
});
