// Match the whole request so a path lookup followed by an edit or explanation
// still receives the ordinary context pack.
// Pronouns, articles, and determiners are never symbol names: "where is it
// defined?" must fall through to retrieval, not look up "it".
const NON_SYMBOL_WORDS = new Set([
    'a', 'an', 'the',
    'i', 'me', 'you', 'he', 'him', 'she', 'her', 'it', 'we', 'us', 'they', 'them',
    'my', 'your', 'his', 'its', 'our', 'their',
    'this', 'that', 'these', 'those',
    'who', 'whom', 'whose', 'what', 'which',
    'myself', 'yourself', 'himself', 'herself', 'itself',
    'ourselves', 'yourselves', 'themselves',
    'someone', 'somebody', 'something', 'anyone', 'anybody', 'anything',
    'everyone', 'everybody', 'everything', 'nobody', 'nothing',
]);
export function definitionFileSymbol(prompt) {
    if (typeof prompt !== 'string' || prompt.length > 400) return null;
    const text = prompt.trim().replace(/`([A-Za-z_$][\w$.]*)`/g, '$1');
    const english = /^(?:which (?:source )?file defines ([\w$.]+)|where is ([\w$.]+) defined|where is the definition of ([\w$.]+))\s*\??(?:\s*return (?:only|just) (?:its |the )?(?:relative )?(?:file )?path\.?)?$/i.exec(text);
    const korean = /^([\w$.]+)\s*(?:(?:함수|심볼)(?:가|이)?\s*)?정의(?:된\s*파일(?:의)?(?:\s*경로)?|\s*파일(?:\s*경로)?)(?:만\s*(?:알려줘|알려주세요)|은\s*어디(?:야|인가요))?[?.!]?$/u.exec(text);
    const name = english?.[1] ?? english?.[2] ?? english?.[3] ?? korean?.[1];
    // A single capital letter ("A", "I") is a plausible class or type name, not
    // the article or pronoun it spells in lower case.
    const stopWord = name && NON_SYMBOL_WORDS.has(name.toLowerCase()) && !/^[A-Z]$/.test(name);
    return name && !stopWord &&
        /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(name) ? name : null;
}

/** Explicit code names are separate evidence from subword relevance. Keep the
 * build/query tokenizer unchanged so existing ask sidecars remain compatible.
 * Ordinary prose words only opt in when quoted, called, or the entire query. */
export function queryIdentifiers(query) {
    const definition = definitionFileSymbol(query);
    if (definition) return new Set([definition]);
    const names = new Set();
    const pattern = /(?<![A-Za-z0-9_$./\\-])[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*(?![A-Za-z0-9_$/\\-]|\.[A-Za-z_$])/g;
    for (const match of query.matchAll(pattern)) {
        const name = match[0];
        const before = query[match.index - 1];
        const after = query.slice(match.index + name.length);
        const quoted = (before === '`' || before === '"' || before === "'") && after[0] === before;
        if (/[a-z0-9][A-Z]|[_$.]|^[A-Z][A-Z0-9]+$/.test(name) ||
            quoted || /^\s*\(/.test(after) || query.trim() === name)
            names.add(name);
    }
    return names;
}

export function matchesIdentifier(name, identifiers) {
    // An unqualified request may name a qualified definition's leaf. A qualified
    // request must match the qualification too: Cache.get must not prefer Other.get.
    return identifiers.has(name) || identifiers.has(name.split('.').at(-1));
}

/** Exact definitions lead; preserve existing order within each evidence class.
 * Scores retain their original meaning, including cross-repo RRF scores. */
export function prependExactHits(exact, ranked, limit) {
    if (limit === 0)
        return [];
    if (exact.length === 0)
        return ranked.slice(0, limit);
    const seen = new Set();
    const hits = [];
    for (const group of [exact, ranked]) {
        for (const hit of group) {
            const key = JSON.stringify([hit.kind, hit.pointer, hit.title]);
            if (seen.has(key))
                continue;
            seen.add(key);
            hits.push(hit);
            if (hits.length === limit)
                return hits;
        }
    }
    return hits.slice(0, limit);
}
