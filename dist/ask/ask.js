/**
 * `grafly ask "<task>"` — the ACTIVE channel.
 *
 * One tool that routes a plain-words query to the right graph and returns a lean,
 * ranked context pack (prose + exact `file:line` + related), never raw JSON and
 * never whole files:
 *
 *   - Structural intent ("what calls X", "callers of X", "what does X import")
 *     → walk the wiring graph's edges and return the neighbour symbols with spans.
 *   - Everything else → lexical rank over concept nodes (prose) and wiring symbols
 *     (name + signature + summary), returning the best few with pointers.
 *
 * v1 is deterministic and $0 (term-overlap scoring, no LLM, no embeddings). The
 * output is markdown so it drops straight into an agent's context.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseFrontmatter } from "../context/frontmatter.js";
import { contextDirFor } from "../context/node-file.js";
import { withSavings, savingsFor, savingsTurnNudge } from "../context/savings.js";
import { loadGraphCached, loadAskIndexCached } from "../graph/load.js";
import { assertPrefixIndexed, pathUnderPrefix, scopeLabel, scopeOf, scopesHereClause, scopesOfGraph, } from "../graph/scopes.js";
import { normalizePathPrefix } from "../util/paths.js";
import { resolveSymbol } from "../graph/traverse.js";
import { combineComparableScopes, rankScopesAndFuse, } from "./fuse.js";
import { rankFilesBounded, } from "./file-rank.js";
import { fileFirstRoundRobin, roundRobinQueues } from "./file-selection.js";
import { personalizedPageRank, personalizedPageRankPrepared, preparePageRankPartitions, } from "./graphrank.js";
import { readSourceFile } from "../util/source.js";
import { counts, tokenize } from "./index-file.js";
import { definitionFileSymbol, matchesIdentifier, prependExactHits, queryIdentifiers } from "./exact-symbol.js";
import { rulesForPointers, formatRules } from "../brain/attach.js";
import { readLink, readRulesCache } from "../brain/link.js";
import { xerjCandidates } from "../search/xerj.js";
import { isTestPath, queryWantsTests } from "./query.js";
import { materialConcepts } from "../materials/index.js";
export { isTestPath };
/** Max source lines to inline per hit — a definition longer than this is
 * truncated with a marker, so one giant function can't blow up the pack. */
const MAX_SPAN_LINES = 80;
/** First real prose line of a node body (skips headings, markers, blanks). */
function firstProse(body) {
    for (const raw of body.split("\n")) {
        const line = raw.trim();
        if (!line || line.startsWith("#") || line.startsWith("<!--") || line.startsWith("-"))
            continue;
        return line;
    }
    return "";
}
const conceptCache = new Map();
function loadCorpus(outDir) {
    const concepts = [];
    const previous = conceptCache.get(outDir);
    const current = new Map();
    if (existsSync(outDir)) {
        for (const entry of readdirSync(outDir)) {
            if (!entry.endsWith(".md") || entry === "INDEX.md")
                continue;
            try {
            const path = join(outDir, entry);
            safePath.assertNoSymlinks(path, outDir);
            const stat = statSync(path);
            if (stat.size > 1024 * 1024) throw new Error("oversize");
            const stamp = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${stat.ino}`;
            const cached = previous?.get(entry);
            const parsed = cached?.stamp === stamp ? cached.parsed : parseFrontmatter(readFileSync(path, "utf8"));
            current.set(entry, { stamp, parsed });
            const fm = parsed.data;
            const sources = Array.isArray(fm.sources)
                ? fm.sources.map((s) => s.path)
                : [];
            const related = Array.isArray(fm.links)
                ? fm.links.map((l) => l.to)
                : [];
            const snippet = firstProse(parsed.content);
            concepts.push({
                slug: String(fm.slug ?? entry.replace(/\.md$/, "")),
                name: String(fm.name ?? ""),
                sources,
                related,
                snippet,
                text: `${fm.name ?? ""} ${snippet} ${sources.join(" ")}`,
            });
            } catch { console.warn(`Skipping invalid Grafly card: ${entry}`); }
        }
    }
    // Re-list on every query: additions, deletions and renames invalidate naturally.
    if (current.size) conceptCache.set(outDir, current);
    else conceptCache.delete(outDir);
    concepts.push(...materialConcepts(outDir));
    return { concepts, graph: loadGraphCached(outDir), askIndex: loadAskIndexCached(outDir) };
}
/** Score a document's token counts against the query counts (name field
 * pre-weighted by caller). Each shared term is weighted by its inverse document
 * frequency (`idf`), so a word that appears in many nodes — "overlay" across a
 * whole widget subsystem, or a repeated word in a pasted issue body — counts for
 * far less than a rare, discriminating identifier ("scrolling"). Without idf,
 * pure term-frequency lets an incidental common word dominate the ranking; this
 * is the lexical half of the keyword-collision fix (graph-rank is the other). */
/** Test files rarely answer "how does X work" / "where is Y" — they mirror the
 * real symbol's tokens, so a test can out-score the definition on a lexical tie
 * and land as the top hit (observed: an `ask` returning a `Test…` function first,
 * sending the agent to the wrong file). A multiplicative de-rank keeps tests in
 * the results (they still matter for "where are the tests") but below the real
 * definition. Covers Go (`_test.go`), JS/TS (`.test.` / `.spec.`), and test dirs. */
const TEST_RANK_PENALTY = 0.35;
function score(query, doc, idf) {
    let s = 0;
    for (const [t, qn] of query) {
        const dn = doc.get(t);
        if (dn)
            s += qn * dn * (idf.get(t) ?? 1);
    }
    return s;
}
/** Inverse document frequency over the scored corpus. `df` counts how many
 * documents (concept nodes + symbol nodes) contain each token; N is the corpus
 * size. `log(1 + N/(1+df))` is the smoothed standard form: monotonically
 * decreasing in df, always positive, ~0 extra weight for a token in every doc. */
function idfFromDf(df, n) {
    const idf = new Map();
    for (const [t, d] of df)
        idf.set(t, Math.log(1 + n / (1 + d)));
    return idf;
}
function computeIdf(docBags) {
    const df = new Map();
    for (const bag of docBags)
        for (const t of bag)
            df.set(t, (df.get(t) ?? 0) + 1);
    return idfFromDf(df, docBags.length);
}
/** Same idf as {@link computeIdf}, but the symbol half of `df` and the doc
 * count come from the build-time sidecar instead of tokenizing the corpus
 * live; only the concept bags (always tokenized live — there are only dozens)
 * are folded in here, the same way `computeIdf` would fold them into the full
 * docBags array. `df` is a commutative sum and `n` is the same total document
 * count either way, so this produces byte-identical idf values to `computeIdf`
 * run over concept-bags + live-tokenized-symbol-bags. */
function computeIdfFromIndex(index, conceptBags) {
    const df = new Map(index.df);
    for (const bag of conceptBags)
        for (const t of bag)
            df.set(t, (df.get(t) ?? 0) + 1);
    return idfFromDf(df, index.docCount + conceptBags.length);
}
/** BM25 term score for a document field, used for the (potentially large) body
 * field. Unlike raw term-frequency, BM25 saturates repeated occurrences (`k1`)
 * and normalizes by document length (`b`, against the corpus-average length
 * `avgdl`), so a big definition — a sprawling test class — can't outrank a
 * tight, on-point function merely by containing more words. Standard params. */
function bm25(query, doc, idf, dl, avgdl) {
    const k1 = 1.2;
    const b = 0.75;
    const norm = k1 * (1 - b + (b * dl) / (avgdl || 1));
    let s = 0;
    for (const t of query.keys()) {
        const tf = doc.get(t);
        if (tf)
            s += (idf.get(t) ?? 1) * ((tf * (k1 + 1)) / (tf + norm));
    }
    return s;
}
/** Exact query terms awarded by the existing lexical fields. Bounded ranking uses
 * presence only: raw name/path/BM25 magnitudes cannot enter the file residual. */
function matchedLexicalTerms(query, name, path, body) {
    const terms = new Set();
    for (const term of query.keys())
        if (name.has(term) || path.has(term) || body.has(term))
            terms.add(term);
    return terms;
}
/** NAME-only query terms behind file-level strong coverage. This intentionally
 * mirrors {@link strongShare}'s plural folding while excluding file nodes at
 * the call site. */
function matchedStrongTerms(query, name) {
    const terms = new Set();
    for (const term of query.keys())
        if (hasTerm(name, term))
            terms.add(term);
    return terms;
}
// ── Structural intent ──────────────────────────────────────────────────────
const INCOMING = /\b(caller|callers|calls?\s+into|who\s+calls|what\s+calls|called\s+by|used\s+by|uses|who\s+imports|what\s+imports(?!\s+(?:does|do|did|is|are)\b)|imported\s+by|importers?)\b/;
const OUTGOING = /\b(callee|callees|what\s+does\s+\w+\s+call|calls\s+what|imports?|depends\s+on)\b/;
const INCOMING_RELS = ["calls", "references", "imports", "implements", "extends"];
const OUTGOING_RELS = ["calls", "references", "imports", "implements", "extends"];
/** Split a prose query into word-like tokens, keeping dots so a qualified name
 * ("Cache.get") or package-qualified name ("pkg.Fn") survives as one token —
 * `resolveSymbol`'s own suffix/last-segment matching handles the rest. */
function subjectWords(query) {
    return [...new Set(query.split(/[^A-Za-z0-9_.]+/).filter(Boolean))];
}
/** Resolve the query's structural subject via {@link resolveSymbol}, trying
 * each word longest-first — the intended subject of a structural query is
 * usually the most specific (longest) identifier-shaped word, never a short
 * verb like "calls" — until one resolves. `tried` is the word that was tried
 * last regardless of outcome, so a caller can name *something* in a fallthrough
 * note even when nothing resolved (e.g. `subjects.length === 0`). This is what
 * makes a qualified/dotted subject like `Cache.get` resolve, where the old
 * plain name-equality lookup (`findSubject`) never matched it.
 *
 * `inPrefix`, when given, filters each word's `resolveSymbol` matches down to
 * nodes under that path prefix BEFORE checking whether any survived — same
 * "narrow the subject resolution" semantics `callers`/`callees`/`impact --in`
 * already have (segment-aware here, via `pathUnderPrefix`). A word that
 * resolves globally but has nothing under the prefix does NOT count as a
 * match; the next (shorter) word is tried instead, same as an unresolved word
 * today — and if nothing survives for ANY word, `subjects.length === 0`
 * naturally falls through to the existing loud fallthrough note. */
function findSubjectNodes(query, graph, inPrefix) {
    const words = subjectWords(query).sort((a, b) => b.length - a.length);
    for (const w of words) {
        let nodes = resolveSymbol(graph, w);
        if (inPrefix)
            nodes = nodes.filter((n) => pathUnderPrefix(n.path, inPrefix));
        if (nodes.length > 0)
            return { nodes, tried: w };
    }
    return { nodes: [], tried: words[0] ?? query };
}
function fallthroughNoteFor(subject) {
    return (`structural index: no entries for '${subject}' — showing lexical matches; ` +
        `for precise edges try grafly callers '${subject}', or grafly grep '${subject}' for every reference (loosen the pattern if it returns nothing)`);
}
function structural(query, graph, limit, inPrefix) {
    const wantsIn = INCOMING.test(query);
    const wantsOut = OUTGOING.test(query);
    if (!wantsIn && !wantsOut)
        return null;
    const { nodes: subjects, tried } = findSubjectNodes(query, graph, inPrefix);
    if (subjects.length === 0)
        return { fallthroughNote: fallthroughNoteFor(tried) };
    const ids = new Set(subjects.map((n) => n.id));
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    const outgoing = wantsOut && !wantsIn; // "what does X call / import" — else default to callers
    const rels = new Set(outgoing ? OUTGOING_RELS : INCOMING_RELS);
    const hits = [];
    const seen = new Set();
    const byPointer = (a, b) => a.pointer.localeCompare(b.pointer);
    const batchSize = Number.isSafeInteger(limit) && limit > 0 ? 2 * limit : Infinity;
    let cutoff;
    for (const e of graph.edges) {
        if (!rels.has(e.relation))
            continue;
        const anchor = outgoing ? e.source : e.target;
        const other = outgoing ? e.target : e.source;
        if (!ids.has(anchor))
            continue;
        const key = other + e.relation;
        if (seen.has(key))
            continue;
        const node = byId.get(other);
        const pointer = node ? `${node.path}:${node.span}` : other;
        // A later tie also loses: the full sort preserves edge order.
        if (cutoff !== undefined && pointer.localeCompare(cutoff) >= 0)
            continue;
        seen.add(key);
        hits.push({
            kind: outgoing ? "callee" : "caller",
            ...(node ? { symbolId: node.id, symbolKind: node.kind } : {}),
            title: node ? node.name : other, // unresolved import target → raw module string
            pointer,
            snippet: node?.summary?.split("\n")[0].trim() ?? node?.signature ?? "",
            relation: e.relation,
            score: 1,
        });
        if (hits.length === batchSize) {
            hits.sort(byPointer);
            hits.length = limit;
            cutoff = hits[limit - 1].pointer;
            // Evicted keys have a fixed pointer and cannot pass this cutoff again.
            seen.clear();
            for (const hit of hits)
                seen.add((hit.symbolId ?? hit.title) + hit.relation);
        }
    }
    // Subject resolved but the graph has no indexed edges for it — same "loud,
    // never a bare empty" contract as `grafly callers`/`callees` — fall through
    // to lexical rather than returning a structural result with zero hits.
    if (hits.length === 0)
        return { fallthroughNote: fallthroughNoteFor(subjects[0].name) };
    hits.sort(byPointer);
    return {
        result: {
            query,
            mode: "structural",
            subject: subjects[0].name,
            hits: hits.slice(0, limit),
            note: outgoing
                ? `outgoing edges from ${subjects[0].name}`
                : `callers / references of ${subjects[0].name}`,
        },
    };
}
// ── Lexical rank ─────────────────────────────────────────────────────────────
/** How much a node's graph-centrality (0..1) can lift its blended score. A
 * lexically-perfect node scores 1.0 on the lexical axis; a graph weight of 0.5
 * lets connectivity reorder near-ties and separate a connected hit from an
 * isolated same-word collision, without letting structure override a clear
 * lexical winner. */
const GRAPH_WEIGHT = 0.5;
/** A node the query never word-matched is pulled into the results only if the
 * walk gives it at least this share of the top node's mass — i.e. it is
 * genuinely central to the matched cluster, not incidentally reachable. This is
 * what surfaces the config/helper a task depends on but didn't name. */
const RESCUE_FLOOR = 0.15;
/** Term presence with plural folding — "packs" finds "pack" and vice versa, so
 * a natural-language plural doesn't read as a miss against identifier tokens. */
function hasTerm(f, t) {
    return f.has(t) || f.has(`${t}s`) || (t.endsWith("s") && f.has(t.slice(0, -1)));
}
/** Idf-weighted share (0..1) of the query a document matches: each query term
 * counts by its rarity, so this separates task prompts from chatter in a way a
 * raw term count can't. A conversational prompt's words are either off-corpus
 * (rare → heavy, unmatched → sinks the ratio) or generic code words ("list",
 * "write": common → near-weightless even when they collide with a symbol name);
 * a task prompt matches exactly its rare, discriminating identifiers. Terms the
 * corpus has never seen take `dfltIdf` (the df=0 weight). */
/** The match-STRENGTH share behind `coverageStrong`: idf-weighted share of the
 * query matched in the node's NAME field ONLY. The PATH field is deliberately
 * excluded — a coincidental generic directory (`gateway/`) or file basename
 * (`gateway.ts`) in an unrelated repo would otherwise clear the strength gate
 * and float that repo to the top; an on-topic path-organized repo is still
 * rescued by the broad-coverage HIGH_FLOOR clause instead. For the same reason
 * a `kind:"file"` node contributes zero strength: its `name` is a basename (a
 * path component), not a symbol name, so a file whose basename happens to share
 * a query word is not a strong match. */
export function strongShare(q, node, doc, idf, dfltIdf) {
    if (node.kind === "file")
        return 0;
    return matchedIdfShare(q, [doc.name], idf, dfltIdf);
}
function matchedIdfShare(q, fields, idf, dfltIdf) {
    let matched = 0;
    let total = 0;
    for (const t of q.keys()) {
        const w = idf.get(t) ?? dfltIdf;
        total += w;
        if (fields.some((f) => hasTerm(f, t)))
            matched += w;
    }
    return total > 0 ? matched / total : 0;
}
/** Normalized query-term IDF mass used by file-level union coverage. Presence
 * comes from the exact term-contribution maps, so plural folding cannot
 * manufacture evidence that the lexical scorer did not award. */
function normalizedQueryWeights(q, idf, dfltIdf) {
    let total = 0;
    for (const t of q.keys())
        total += idf.get(t) ?? dfltIdf;
    if (total <= 0)
        return new Map();
    return new Map([...q.keys()].map((term) => [term, (idf.get(term) ?? dfltIdf) / total]));
}
function lexical(query, corpus, limit, graphRank, inPrefix, fileFirst = true, fileComplement = false, fileTopLock = false, includeRankingMetadata = false, candidateIds) {
    // Binary query terms: a word repeated in a pasted issue body counts once, so a
    // ranty description can't linearly amplify an incidental word.
    const q = new Map([...counts(tokenize(query)).keys()].map((t) => [t, 1]));
    const graph = corpus.graph;
    // Test-file de-ranking is query-aware: a query that ASKS about tests wants test
    // files on top, so it gets no penalty; every other query wants the real
    // definition first. This stops a test that merely contains the query's literals
    // (e.g. `TestDownloadStall` matching "download stall") from outranking the
    // source it exercises — the "tests ranked above the actual code" trap.
    const wantsTests = queryWantsTests(query);
    // A declaration file beside its indexed implementation repeats the same names
    // without the behavior, so it ranks with the same penalty unless asked for.
    const wantsDeclarations = /\b(?:d\.[mc]?ts|declarations?|typings?|types?)\b/i.test(query);
    const indexedFiles = wantsDeclarations ? new Set() : new Set((graph?.nodes ?? []).filter((n) => n.kind === "file").map((n) => n.path));
    const shadowedDeclaration = (path) => {
        const m = /\.d\.([mc]?)ts$/.exec(path);
        return !!m && indexedFiles.has(`${path.slice(0, m.index)}.${m[1]}js`);
    };
    const testFactor = (path) => ((!wantsTests && isTestPath(path)) || shadowedDeclaration(path) ? TEST_RANK_PENALTY : 1);
    // ── Pass 1: tokenize every scored field once, and collect per-document token
    // bags so IDF can down-weight words that occur across the whole corpus. `--in`
    // drops a concept unless at least one of its sources falls under the prefix —
    // filtering happens here, before any scoring, so a narrowed query never sees
    // an unrelated concept from outside the prefix. ──
    const conceptDocs = corpus.concepts
        .filter((c) => !inPrefix || c.sources.some((p) => pathUnderPrefix(p, inPrefix)))
        .map((c) => ({
        c,
        name: counts(tokenize(c.name)),
        body: counts(tokenize(c.text)),
    }));
    // A build-time sidecar (`.cache/ask-index.json`) is usable only when it covers
    // every node in the current graph: `docs.length === graph.nodes.length` is a
    // cheap staleness guard (an id-level check below catches a same-count but
    // mismatched set, e.g. a hand-edited or corrupt sidecar). Anything short of
    // that — missing, unparseable, unknown version, wrong count, mismatched ids —
    // falls back to live tokenization so results never depend on the sidecar
    // existing; see `readAskIndex`'s own null-on-anything-off contract.
    //
    // `--in` does NOT disable the sidecar here: `writeGraph` strips `body_text`
    // from every node it serializes (see `write.ts`) — the sidecar's per-doc
    // `docs[].body` bags are the ONLY place a symbol's body tokens survive on a
    // graph loaded from disk. Bypassing the sidecar under `--in` would silently
    // empty out `body` for every node (falling back to `n.body_text ?? ""`,
    // always `""` post-slim-serialization), losing every body-only match under
    // the filtered prefix. What DOES need bypassing under `--in` is the
    // sidecar's GLOBAL `df`/`docCount`/`avgBodyLen` — those cover the whole
    // corpus, not the filtered subset — so each read of those three fields below
    // is separately gated on `!inPrefix`, while the per-doc bags (used to build
    // `symbolDocs` right after this) are used unconditionally.
    let docById = null;
    if (corpus.askIndex && graph && corpus.askIndex.docs.length === graph.nodes.length) {
        const map = new Map(corpus.askIndex.docs.map((d) => [d.id, d]));
        if (graph.nodes.every((n) => map.has(n.id)))
            docById = map;
    }
    const askIndex = docById ? corpus.askIndex : null;
    // Symbols AND file nodes are scored: a symbol's body_text is its definition;
    // a file's body_text is the module-level residual (imports/constants not in
    // any symbol). Including files closes the recall gap where a gold file's only
    // query-relevant text lives outside every function/class. `--in` filters the
    // node set here, at the very top, before any scoring — every downstream stat
    // (idf, avgdl, candidates, the per-scope partition below) then naturally
    // reflects only the filtered set with no other code needing to know about it.
    const graphNodes = inPrefix ? (graph?.nodes ?? []).filter((n) => pathUnderPrefix(n.path, inPrefix)) : (graph?.nodes ?? []);
    // Global statistics stay authoritative in the complete sidecar. Scoped
    // queries retain all scoped bags for their own IDF/length statistics.
    const scoringNodes = candidateIds && askIndex && !inPrefix
        ? graphNodes.filter((node) => candidateIds.has(node.id)) : graphNodes;
    const symbolDocs = scoringNodes.map((n) => {
        const d = docById?.get(n.id);
        if (d)
            return { n, name: new Map(d.name), path: new Map(d.path), body: new Map(d.body) };
        return {
            n,
            name: counts(tokenize(n.name)),
            path: counts(tokenize(n.path)),
            // The body (indexed at build) joins the signature + summary as the low-weight
            // body field, so a term that appears only in the code — not the name/signature
            // — still makes the node findable. IDF (from these same bags) keeps a word
            // common across many bodies from dominating. `body_text` is absent on every
            // node loaded from a wiring.json written after the slim-serialization change
            // (it's stripped there — see `write.ts`) as well as on file nodes and
            // pre-body_text graphs; `?? ""` degrades gracefully to signature+summary
            // only, it never crashes on the missing field.
            body: counts(tokenize(`${n.signature ?? ""} ${n.summary ?? ""} ${n.body_text ?? ""}`)),
        };
    });
    const conceptBags = conceptDocs.map((d) => new Set([...d.name.keys(), ...d.body.keys()]));
    // IDF must see the SAME inputs either way: with a sidecar, its `df` (stored
    // WITHOUT concepts) plus these live concept bags reproduces exactly what
    // `computeIdf` below would compute from concept+symbol bags tokenized live.
    // `askIndex.df` is a corpus-GLOBAL count, so `--in` can't use it — the
    // filtered doc set needs its own idf, computed from (already-filtered)
    // `symbolDocs`' own bags, regardless of where those bags came from.
    const idf = askIndex && !inPrefix
        ? computeIdfFromIndex(askIndex, conceptBags)
        : computeIdf([...conceptBags, ...symbolDocs.map((d) => new Set([...d.name.keys(), ...d.path.keys(), ...d.body.keys()]))]);
    // Per-hit idf-weighted coverage, kept out of the public AskHit shape; only
    // the top hit's value survives, as `coverage` on the result. The df=0 weight
    // mirrors idfFromDf's formula at df=0 for whichever corpus size idf was
    // computed from. Same `--in` reasoning as `idf` above: `askIndex.docCount`
    // is global.
    const nDocs = askIndex && !inPrefix
        ? askIndex.docCount + conceptBags.length
        : conceptBags.length + symbolDocs.length;
    const dfltIdf = Math.log(1 + nDocs);
    const matchedOf = new Map();
    // Parallel to matchedOf, but over NAME+PATH only (body dropped) — the
    // match-strength signal exported as `coverageStrong`.
    const matchedStrongOf = new Map();
    // Final listwise selection groups code hits by exact source path. Concepts
    // use singleton pseudo-groups so they remain ordinary ranked candidates
    // without masquerading as every file listed in their sources.
    const selectionGroupOf = new Map();
    // ── Concepts (prose nodes; not in the wiring graph) ──
    const conceptHits = [];
    let maxConcept = 0;
    for (const { c, name, body } of conceptDocs) {
        const total = score(q, name, idf) * 3 + score(q, body, idf);
        if (total > 0) {
            maxConcept = Math.max(maxConcept, total);
            const hit = {
                kind: c.kind ?? "concept",
                title: c.name || c.slug,
                pointer: c.pointer ?? (c.sources.join(", ") || c.slug),
                snippet: c.snippet,
                related: c.related,
                ...(c.material ? { material: c.material, references: c.references } : {}),
                score: total,
            };
            matchedOf.set(hit, matchedIdfShare(q, [name, body], idf, dfltIdf));
            matchedStrongOf.set(hit, matchedIdfShare(q, [name], idf, dfltIdf)); // concepts have no path field
            // A concept is one singleton partition even if two source entries reuse
            // the same slug; include its stable encounter index to prevent accidental
            // grouping by frontmatter alone.
            // Chunks of one material file share a group, so a long document cannot take
            // several slots before every other file and document has emitted once.
            selectionGroupOf.set(hit, c.material?.path
                ? `material:${c.material.path}`
                : `concept:${c.slug}:${conceptHits.length}`);
            conceptHits.push(hit);
        }
    }
    // ── Symbols (wiring graph): lexical score per node, keyed by id ──
    const byId = new Map(graphNodes.map((n) => [n.id, n]));
    // One resolved call in each direction fits beside a hit, including when --in narrows the graph.
    const caller = new Map();
    const callee = new Map();
    for (const { relation, source, target } of graph?.edges ?? []) {
        if (relation !== "calls" || !byId.has(source) || !byId.has(target))
            continue;
        if (!caller.has(target)) caller.set(target, byId.get(source).name);
        if (!callee.has(source)) callee.set(source, byId.get(target).name);
    }
    const bodyLen = (m) => {
        let s = 0;
        for (const v of m.values())
            s += v;
        return s;
    };
    const docsById = new Map(symbolDocs.map((d) => [d.n.id, d]));
    const symbolHits = [];
    const baselineSymbolHits = [];
    const baselineHitById = new Map();
    const fileQueueHitsByGroup = new Map();
    const baselineQueueHitsByGroup = new Map();
    const fileGroups = [];
    const needsFileQueues = fileComplement && (fileTopLock || includeRankingMetadata);
    const makeSymbolHit = (id, hitScore, scope) => {
        const n = byId.get(id);
        if (!n)
            return null;
        const hit = {
            kind: "symbol",
            symbolId: id,
            ...(n.kind === "file" ? { fileSpan: n.span } : {}),
            ...(caller.has(id) ? { caller: caller.get(id) } : {}),
            ...(callee.has(id) ? { callee: callee.get(id) } : {}),
            title: `${n.name} · ${n.kind}`,
            pointer: n.kind === "file" ? n.path : `${n.path}:${n.span}`,
            snippet: n.summary?.split("\n")[0].trim() ?? n.signature ?? "",
            score: hitScore,
            ...(scope === undefined ? {} : { scope }),
        };
        const d = docsById.get(id);
        matchedOf.set(hit, d ? matchedIdfShare(q, [d.name, d.path, d.body], idf, dfltIdf) : 0);
        matchedStrongOf.set(hit, d ? strongShare(q, n, d, idf, dfltIdf) : 0);
        selectionGroupOf.set(hit, `file:${n.path}`);
        return hit;
    };
    const symbolTitle = (id) => {
        const n = byId.get(id);
        return n ? `${n.name} · ${n.kind}` : id;
    };
    // The single-vs-multi-scope branch keys on `scopesOfGraph` ONLY: one scope
    // (or no graph) keeps the original local scoring path.
    const scopes = graph ? scopesOfGraph(graph) : null;
    let scopeMeta;
    // The BM25 length prior, corpus-global like `idf`/`dfltIdf` above. Hoisted out
    // of the single-scope branch so BOTH paths score against the same statistics
    // — that shared basis is half of what makes multi-scope scores comparable
    // (see fuse.ts's module header). Under `--in`, the sidecar's `avgBodyLen`
    // covers the whole corpus and must not be reused for the filtered set.
    const avgBodyLen = askIndex && !inPrefix
        ? askIndex.avgBodyLen
        : symbolDocs.length
            ? symbolDocs.reduce((a, d) => a + bodyLen(d.body), 0) / symbolDocs.length
            : 0;
    const candidateDocs = candidateIds ? symbolDocs.filter((doc) => candidateIds.has(doc.n.id)) : symbolDocs;
    // Populated only for bounded file ranking. The baseline path pays no allocation
    // or matched-term tracking cost, and their scalar lexical path remains exact.
    const rawLexicalById = new Map();
    const matchedTermsById = new Map();
    const matchedStrongTermsById = new Map();
    const fileQueryWeights = fileComplement
        ? normalizedQueryWeights(q, idf, dfltIdf)
        : new Map();
    const spanStart = (span) => {
        const match = span.match(/^L(\d+)-L\d+$/);
        return match ? Number(match[1]) : Number.POSITIVE_INFINITY;
    };
    // Both scope paths use the same corpus statistics and lexical evidence.
    const scoreDocs = (docs) => {
        const scores = new Map();
        for (const { n, name, path, body } of docs) {
            const total = (score(q, name, idf) * 3 + score(q, path, idf) * 2 +
                bm25(q, body, idf, bodyLen(body), avgBodyLen)) * testFactor(n.path);
            if (!(total > 0))
                continue;
            scores.set(n.id, total);
            if (fileComplement) {
                rawLexicalById.set(n.id, total);
                matchedTermsById.set(n.id, matchedLexicalTerms(q, name, path, body));
                if (n.kind !== "file")
                    matchedStrongTermsById.set(n.id, matchedStrongTerms(q, name));
            }
        }
        return scores;
    };
    const appendFileGroup = (file, leaderScore, scoreFor, scopeFor = () => undefined) => {
        const materializeFileQueue = () => file.queue.flatMap((member, index) => {
            if (index > 0) {
                const baselineHit = baselineHitById.get(member.id);
                if (baselineHit)
                    return [baselineHit];
            }
            const hit = makeSymbolHit(member.id, index === 0 ? leaderScore : scoreFor(member), scopeFor(member));
            return hit ? [hit] : [];
        });
        const materializeBaselineQueue = () => file.queue.flatMap((member) => {
            const hit = makeSymbolHit(member.id, scoreFor(member), scopeFor(member));
            return hit ? [hit] : [];
        });
        const leader = file.queue[0];
        const hit = !includeRankingMetadata && leader
            ? makeSymbolHit(leader.id, leaderScore, scopeFor(leader)) : null;
        const hits = includeRankingMetadata ? materializeFileQueue() : hit ? [hit] : [];
        if (!hits.length)
            return;
        const group = {
            key: `file:${file.file}`,
            hits,
            coverage: file.unionCoverage,
            coverageStrong: file.unionStrongCoverage,
        };
        fileQueueHitsByGroup.set(group.key, materializeFileQueue);
        baselineQueueHitsByGroup.set(group.key, materializeBaselineQueue);
        fileGroups.push(group);
        symbolHits.push(hits[0]);
    };
    if (scopes && scopes.length > 1) {
        // ── Multi-scope repo: partition by sub-project and walk each subgraph
        // separately — so the big scope can't drown the small one — but score every
        // scope against the repo-wide statistics, so the results stay comparable and
        // can be ordered by score. Same scoring functions and blend as the
        // single-scope path; the combination itself lives in fuse.ts. ──
        const byScope = new Map();
        const scopeById = new Map();
        for (const d of candidateDocs) {
            const s = scopeOf(d.n.path, scopes).prefix;
            scopeById.set(d.n.id, s);
            const list = byScope.get(s);
            if (list)
                list.push(d);
            else
                byScope.set(s, [d]);
        }
        // Lazily build every scope's PageRank topology in one node/edge pass. The
        // old nodeFilter path rebuilt the full repo adjacency once per matching
        // scope; on large multi-project repos that turned one query into hundreds
        // of full graph scans before the participation gate could run. Waiting for
        // the first walk keeps no-match and graphRank:false queries edge-scan free.
        let pageRankByScope;
        let collapsedComponents = [];
        let collapsedComponentById;
        let collapsedFileByRepresentative;
        const fusion = rankScopesAndFuse([...byScope.keys()].sort(), {
            lex: (s) => scoreDocs(byScope.get(s)),
            // Body-only suppression: does any doc in this scope carry a query term
            // in an identifier (name) or its path, rather than only in prose?
            hasIdentifierMatch: (s) => (byScope.get(s) ?? []).some(({ name, path }) => {
                for (const t of q.keys())
                    if (hasTerm(name, t) || hasTerm(path, t))
                        return true;
                return false;
            }),
            walk: (s, seeds) => {
                if (!graphRank)
                    return new Map();
                pageRankByScope ??= preparePageRankPartitions(graph, (id) => scopeById.get(id));
                const topology = pageRankByScope?.get(s);
                return topology
                    ? personalizedPageRankPrepared(topology, seeds)
                    : new Map();
            },
            rankFactor: (_s, id) => testFactor(byId.get(id)?.path ?? ""),
            collapseCandidates: fileComplement
                ? (candidates) => {
                    collapsedComponents = [...candidates];
                    collapsedComponentById = new Map(candidates.map((candidate) => [candidate.id, candidate]));
                    const fileCandidates = candidates.map((candidate) => {
                        const n = byId.get(candidate.id);
                        const rawLexical = rawLexicalById.get(candidate.id) ?? 0;
                        return {
                            id: candidate.id,
                            file: n?.path ?? "",
                            kind: n?.kind === "file" ? "file" : "symbol",
                            rawLexical,
                            lexical: candidate.lexical,
                            graph: candidate.graph,
                            rankFactor: candidate.rankFactor,
                            baselineScore: candidate.score,
                            baselineTieKey: symbolTitle(candidate.id),
                            matchedTerms: matchedTermsById.get(candidate.id) ?? new Set(),
                            matchedStrongTerms: matchedStrongTermsById.get(candidate.id) ?? new Set(),
                            eligible: Boolean(n && n.kind !== "file" && rawLexical > 0),
                            spanStart: n ? spanStart(n.span) : undefined,
                        };
                    });
                    const rankedFiles = rankFilesBounded(fileCandidates, fileQueryWeights);
                    collapsedFileByRepresentative = new Map(rankedFiles.map((file) => [file.representative.id, file]));
                    return rankedFiles.map((file) => {
                        const component = collapsedComponentById.get(file.representative.id);
                        return {
                            id: file.representative.id,
                            scope: component.scope,
                            score: file.score,
                        };
                    });
                }
                : undefined,
        }, GRAPH_WEIGHT, RESCUE_FLOOR);
        if (needsFileQueues) {
            const baselineFusion = combineComparableScopes(collapsedComponents.map(({ id, scope, score }) => ({ id, scope, score })));
            const baselineScoreById = new Map(baselineFusion.ranked.map((ranked) => [ranked.id, ranked.score]));
            const baselineDisplayOrder = (a, b) => b.score - a.score || symbolTitle(a.id).localeCompare(symbolTitle(b.id));
            let baselineTopRanked = baselineFusion.ranked[0];
            for (const ranked of baselineFusion.ranked.slice(1))
                if (baselineTopRanked && baselineDisplayOrder(ranked, baselineTopRanked) < 0)
                    baselineTopRanked = ranked;
            const baselineHitsToBuild = includeRankingMetadata
                ? [...baselineFusion.ranked].sort(baselineDisplayOrder)
                : baselineTopRanked
                    ? [baselineTopRanked]
                    : [];
            for (const ranked of baselineHitsToBuild) {
                const hit = makeSymbolHit(ranked.id, ranked.score, ranked.scope);
                if (hit) {
                    baselineSymbolHits.push(hit);
                    baselineHitById.set(ranked.id, hit);
                }
            }
            for (const ranked of fusion.ranked) {
                const file = collapsedFileByRepresentative?.get(ranked.id);
                if (!file)
                    continue;
                appendFileGroup(file, ranked.score,
                    (member) => baselineScoreById.get(member.id) ?? member.baselineScore,
                    (member) => collapsedComponentById?.get(member.id)?.scope ?? ranked.scope);
            }
        }
        else {
            for (const ranked of fusion.ranked) {
                const hit = makeSymbolHit(ranked.id, ranked.score, ranked.scope);
                if (hit)
                    symbolHits.push(hit);
            }
        }
        // Label + footer only when federation actually happened (or a scope was
        // gated out and is worth mentioning) — a query matching one scope of a
        // multi-scope repo reads exactly like today.
        if (fusion.federated.length > 1 || fusion.alsoMatched.length > 0)
            scopeMeta = { federated: fusion.federated, alsoMatched: fusion.alsoMatched };
    }
    else {
        // Single-scope: the pre-scopes ranking path, byte-identical output when
        // `--in` is absent (Task 3's regression guarantee: `askIndex && !inPrefix`
        // reduces to plain `askIndex` when `inPrefix` is undefined). `avgBodyLen` is
        // now defined once above and shared with the multi-scope branch.
        const lex = scoreDocs(candidateDocs);
        let maxLex = 0;
        for (const value of lex.values())
            maxLex = Math.max(maxLex, value);
        // ── Graph-rank: let connectivity to the matched set reorder and rescue ──
        // `--in` restricts the walk itself, not just the seeds: without a nodeFilter
        // here, a RESCUE_FLOOR-qualifying neighbour OUTSIDE the prefix could still
        // surface, defeating the "filters before scoring" contract.
        const pr = graphRank && graph && lex.size > 0
            ? personalizedPageRank(graph, lex, inPrefix ? { nodeFilter: (id) => pathUnderPrefix(byId.get(id)?.path ?? "", inPrefix) } : {})
            : new Map();
        // Candidate symbols = everything the query word-matched, plus nodes the walk
        // found strongly central even without a word match (RESCUE_FLOOR).
        const candidates = new Set(lex.keys());
        for (const [id, p] of pr)
            if (p >= RESCUE_FLOOR)
                candidates.add(id);
        const singleCandidates = [];
        for (const id of candidates) {
            const n = byId.get(id);
            if (!n)
                continue;
            const lexical = maxLex > 0 ? (lex.get(id) ?? 0) / maxLex : 0;
            const graphScore = pr.get(id) ?? 0;
            const rankFactor = testFactor(n.path);
            // Apply the test penalty after normalization too. Applying it only to the
            // raw lexical score is not enough: if a test is still the strongest raw
            // match, dividing by maxLex restores it to 1.0 and erases the de-rank.
            const baseline = (lexical + GRAPH_WEIGHT * graphScore) * rankFactor;
            if (baseline <= 0)
                continue;
            singleCandidates.push({ id, n, lexical, graph: graphScore, rankFactor, baseline });
        }
        const candidateById = fileComplement
            ? new Map(singleCandidates.map((candidate) => [candidate.id, candidate]))
            : undefined;
        const rankedFiles = fileComplement
            ? rankFilesBounded(singleCandidates.map((candidate) => {
                const rawLexical = rawLexicalById.get(candidate.id) ?? 0;
                return {
                    id: candidate.id,
                    file: candidate.n.path,
                    kind: candidate.n.kind === "file" ? "file" : "symbol",
                    rawLexical,
                    lexical: candidate.lexical,
                    graph: candidate.graph,
                    rankFactor: candidate.rankFactor,
                    baselineScore: candidate.baseline,
                    baselineTieKey: symbolTitle(candidate.id),
                    matchedTerms: matchedTermsById.get(candidate.id) ?? new Set(),
                    matchedStrongTerms: matchedStrongTermsById.get(candidate.id) ?? new Set(),
                    eligible: candidate.n.kind !== "file" && rawLexical > 0,
                    spanStart: spanStart(candidate.n.span),
                };
            }), fileQueryWeights)
            : undefined;
        if (needsFileQueues && rankedFiles) {
            const baselineCandidateOrder = (a, b) => b.baseline - a.baseline ||
                `${a.n.name} · ${a.n.kind}`.localeCompare(`${b.n.name} · ${b.n.kind}`);
            let baselineTopCandidate = singleCandidates[0];
            for (const candidate of singleCandidates.slice(1))
                if (baselineTopCandidate && baselineCandidateOrder(candidate, baselineTopCandidate) < 0)
                    baselineTopCandidate = candidate;
            const baselineCandidatesToBuild = includeRankingMetadata
                ? [...singleCandidates].sort(baselineCandidateOrder)
                : baselineTopCandidate
                    ? [baselineTopCandidate]
                    : [];
            for (const candidate of baselineCandidatesToBuild) {
                const hit = makeSymbolHit(candidate.id, candidate.baseline);
                if (hit) {
                    baselineSymbolHits.push(hit);
                    baselineHitById.set(candidate.id, hit);
                }
            }
            for (const file of rankedFiles) {
                appendFileGroup(file, file.score, (member) => member.baselineScore);
            }
        }
        else if (rankedFiles) {
            for (const file of rankedFiles) {
                const candidate = candidateById?.get(file.representative.id);
                const hit = candidate ? makeSymbolHit(candidate.id, file.score) : null;
                if (hit)
                    symbolHits.push(hit);
            }
        }
        else {
            for (const candidate of singleCandidates) {
                const hit = makeSymbolHit(candidate.id, candidate.baseline);
                if (hit)
                    symbolHits.push(hit);
            }
        }
    }
    // Concepts and symbols live on comparable 0..~1.5 scales so they merge fairly:
    // concept scores are normalized to their own max; symbol scores use the
    // lexical-normalized + graph-weighted blend.
    for (const h of conceptHits)
        h.score = maxConcept > 0 ? h.score / maxConcept : 0;
    const scored = [...conceptHits, ...symbolHits];
    scored.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
    const baselineScored = needsFileQueues
        ? [...conceptHits, ...baselineSymbolHits].sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
        : scored;
    const conceptGroupByKey = new Map();
    for (const [index, hit] of [...conceptHits].sort((a, b) => b.score - a.score || a.title.localeCompare(b.title)).entries()) {
        const key = selectionGroupOf.get(hit) ?? `concept:${index}`;
        const group = conceptGroupByKey.get(key);
        if (group)
            group.hits.push(hit);
        else
            conceptGroupByKey.set(key, {
                key,
                hits: [hit],
                coverage: matchedOf.get(hit) ?? 0,
                coverageStrong: matchedStrongOf.get(hit) ?? 0,
            });
    }
    const conceptGroups = [...conceptGroupByKey.values()];
    const unlockedGroups = [...conceptGroups, ...fileGroups].sort((a, b) => b.hits[0].score - a.hits[0].score ||
        a.hits[0].title.localeCompare(b.hits[0].title));
    const sameHit = (a, b) => a.kind === b.kind && a.pointer === b.pointer && a.title === b.title && a.material?.id === b.material?.id;
    let projectedGroups = unlockedGroups;
    let lockedGroupKey;
    if (fileTopLock && fileFirst && baselineScored[0]) {
        const baselineTop = baselineScored[0];
        const key = selectionGroupOf.get(baselineTop) ?? "locked:top";
        lockedGroupKey = key;
        const existing = unlockedGroups.find((group) => group.key === key);
        const baselineQueue = includeRankingMetadata || limit > unlockedGroups.length
            ? baselineQueueHitsByGroup.get(key)?.() ?? baselineScored.filter((hit) => (selectionGroupOf.get(hit) ?? "") === key)
            : [];
        const locked = existing
            ? {
                ...existing,
                hits: [
                    baselineTop,
                    ...baselineQueue.filter((hit) => !sameHit(hit, baselineTop)),
                ],
            }
            : {
                key,
                hits: baselineQueue.length ? baselineQueue : [baselineTop],
                coverage: matchedOf.get(baselineTop) ?? 0,
                coverageStrong: matchedStrongOf.get(baselineTop) ?? 0,
            };
        projectedGroups = [
            locked,
            ...unlockedGroups.filter((group) => group.key !== key),
        ];
    }
    // Ranking always sees the complete candidate universe, but a normal bounded
    // request usually needs only one leader per file. Materialize secondary span
    // queues only when the requested output can actually reach a second round.
    if (fileTopLock &&
        fileFirst &&
        !includeRankingMetadata &&
        limit > projectedGroups.length) {
        projectedGroups = projectedGroups.map((group) => {
            if (group.key === lockedGroupKey)
                return group;
            const materialize = fileQueueHitsByGroup.get(group.key);
            return materialize ? { ...group, hits: materialize() } : group;
        });
    }
    // File-aware ranking feeds latent groups to the existing file-first frontier.
    // Leaders are listed first so every file/concept emits once before any
    // secondary span; each group's remaining queue retains baseline order.
    const ordinarySelected = fileTopLock && fileFirst
        ? roundRobinQueues(projectedGroups.map((group) => group.hits), limit)
        : fileFirst
            ? fileFirstRoundRobin(scored.map((hit, index) => ({
                group: selectionGroupOf.get(hit) ?? `ungrouped:${index}`,
                value: hit,
            })), limit)
            : scored;
    // Resolve explicit names against definitions BEFORE the output limit. The
    // exact definition may be a secondary span or absent from the lexical list
    // altogether (e.g. a quoted stopword such as `get`). Never promote a mere
    // body mention or file name. Structural queries return before this path.
    const identifiers = queryIdentifiers(query);
    const existingByPointer = identifiers.size
        ? new Map([...scored, ...baselineScored].map((hit) => [hit.pointer, hit]))
        : new Map();
    const exact = identifiers.size ? graphNodes
        .filter((n) => n.kind !== "file" && matchesIdentifier(n.name, identifiers))
        .map((n) => {
            const previous = existingByPointer.get(`${n.path}:${n.span}`);
            const scope = scopes && scopes.length > 1 ? scopeOf(n.path, scopes).prefix : undefined;
            const hit = makeSymbolHit(n.id, previous?.score ?? 0, scope);
            hit.exactSymbol = true;
            return hit;
        })
        .sort((a, b) => testFactor(b.pointer.replace(/:L\d+-L\d+$/, "")) - testFactor(a.pointer.replace(/:L\d+-L\d+$/, "")) ||
            b.score - a.score || a.title.localeCompare(b.title) || a.pointer.localeCompare(b.pointer)) : [];
    const exactLeaders = fileFirst
        ? fileFirstRoundRobin(exact.map((hit) => ({ group: selectionGroupOf.get(hit), value: hit })))
        : exact;
    const selected = exactLeaders.length && definitionFileSymbol(query)
        ? prependExactHits(exactLeaders, [], limit)
        : prependExactHits(exactLeaders, ordinarySelected, limit);
    const top = selected[0] ?? scored[0];
    if (fileTopLock && top?.scope && scopeMeta) {
        scopeMeta = {
            federated: [...new Set([top.scope, ...scopeMeta.federated])],
            alsoMatched: scopeMeta.alsoMatched.filter((match) => match.scope !== top.scope),
        };
    }
    let ranking;
    if (includeRankingMetadata && needsFileQueues) {
        const visibleGroups = unlockedGroups.slice(0, limit);
        const baselineByGroup = new Map(visibleGroups.map((group) => [group.key, []]));
        if (visibleGroups.length) {
            for (const hit of baselineScored) {
                const queue = baselineByGroup.get(selectionGroupOf.get(hit));
                if (queue && (limit < 0 || queue.length < limit))
                    queue.push(hit);
            }
        }
        ranking = {
            groups: visibleGroups.map((group) => ({
                ...group,
                hits: group.hits.slice(0, limit),
                baselineHits: baselineByGroup.get(group.key).slice(0, limit),
            })),
            baseline: baselineScored.slice(0, limit).map((hit, index) => ({
                group: selectionGroupOf.get(hit) ?? `ungrouped:${index}`,
                hit,
            })),
            baselineCoverage: baselineScored[0]
                ? matchedOf.get(baselineScored[0]) ?? 0
                : undefined,
            baselineCoverageStrong: baselineScored[0]
                ? matchedStrongOf.get(baselineScored[0]) ?? 0
                : undefined,
        };
    }
    return {
        query,
        mode: selected.length ? "lexical" : "empty",
        hits: selected.slice(0, limit),
        scopes: scopeMeta,
        coverage: top && q.size > 0 ? matchedOf.get(top) ?? 0 : undefined,
        coverageStrong: top && q.size > 0 ? matchedStrongOf.get(top) ?? 0 : undefined,
        ...(ranking ? { ranking } : {}),
        // Zero hits on a genuinely multi-scope graph names the scopes that exist,
        // so a query that missed everywhere still tells the caller where to look.
        note: selected.length
            ? undefined
            : `no matching nodes — try different words, or \`grafly build\` if grafly/ is empty${scopesHereClause(scopes ?? [])}`,
    };
}
/** Parse a `path:Lx-Ly` pointer into its parts, or null if it isn't one
 * (concept multi-path lists and raw import strings return null). */
function parseSpan(pointer) {
    const m = pointer.match(/^(.*):L(\d+)-L(\d+)$/);
    if (!m)
        return null;
    return { path: m[1], from: Number(m[2]), to: Number(m[3]) };
}
function readSourceLines(root, path) {
    try {
        // Graph pointers are data, not permission to read outside the checkout.
        // Resolve links too: a repo-relative symlink can point outside the repo.
        if (isAbsolute(path))
            return null;
        const base = realpathSync(root);
        const file = realpathSync(resolve(base, path));
        const rel = relative(base, file);
        if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
            return null;
        const source = readSourceFile(file);
        return source === null ? null : source.split(/\r?\n/);
    }
    catch {
        return null;
    }
}
/** Attach inlined source to every hit whose pointer is a real `path:span`.
 * Crux-first: when the graph carries an LLM-chosen crux for the hit's node and
 * `full` is off, inline that ≤8-line excerpt (with an escalation marker) rather
 * than the whole definition — most hits only need the decision point, and the
 * marker tells the agent exactly how to get the rest when this one doesn't. */
function inlineSource(root, hits, graph, full) {
    const cruxByPointer = new Map();
    if (!full && graph) {
        for (const n of graph.nodes)
            if (n.crux?.code && n.summary_state !== "stale")
                cruxByPointer.set(`${n.path}:${n.span}`, n.crux.code);
    }
    const byPath = new Map();
    for (const h of hits) {
        if (h.material) continue; // Binary/page evidence comes from the extraction cache.
        const s = parseSpan(h.pointer);
        if (!s)
            continue;
        const crux = cruxByPointer.get(h.pointer);
        if (crux) {
            h.code = `${crux}\n… (crux — full definition at ${h.pointer}; rerun with --full)`;
            continue;
        }
        if (!byPath.has(s.path)) byPath.set(s.path, []);
        byPath.get(s.path).push({ hit: h, from: s.from, to: s.to });
    }
    for (const [path, spans] of byPath) {
        const lines = readSourceLines(root, path);
        if (!lines) continue;
        for (const { hit, from, to } of spans) {
            const start = Math.max(1, from);
            const end = Math.min(lines.length, to);
            const stop = Math.min(end, start - 1 + MAX_SPAN_LINES);
            const slice = lines.slice(start - 1, stop);
            if (stop < end)
                slice.push(`… (+${end - stop} more lines; open ${path}:L${start}-L${end})`);
            const code = slice.join("\n");
            if (code) hit.code = code;
        }
    }
}
/** Every repo-relative file path a set of hits points into (dedup). A symbol
 * pointer is `path:span`; a concept pointer is a comma-joined path list.
 * Exported for the answer cache (cli.ts), which fingerprints exactly these
 * files when it stores an answer for replay. */
export function hitFiles(hits) {
    const files = new Set();
    for (const h of hits) {
        if (h.material) { files.add(h.material.path); continue; }
        const span = parseSpan(h.pointer);
        if (span) {
            files.add(span.path);
            continue;
        }
        for (const p of h.pointer.split(",").map((s) => s.trim()))
            if (p && !p.includes(" "))
                files.add(p);
    }
    return files;
}
/** Baseline = whole size of the files these hits cover, read from the sizes the
 * build stored on each file node. Zero when the graph predates the `chars` field
 * (a pre-upgrade index) — the caller then just omits the estimate. */
function baselineFor(hits, graph) {
    if (!graph)
        return undefined;
    return savingsFor(graph, hitFiles(hits));
}
/** Answer a query from the grafly/ graph at `dir`. Deterministic, $0. */
export function ask(dir, query, opts = {}) {
    const root = resolve(dir);
    const outDir = contextDirFor(root, opts.contextDir);
    const corpus = loadCorpus(outDir);
    return askFromCorpus(root, query, opts, corpus);
}

/** Async retrieval preserves the synchronous public ask API. Only lexical
 * queries consult the embedded XERJ core (or an explicit legacy server);
 * structural queries stay in Grafly. */
export async function askAsync(dir, query, opts = {}) {
    const root = resolve(dir);
    const outDir = contextDirFor(root, opts.contextDir);
    const corpus = loadCorpus(outDir);
    const prefix = opts.in ? normalizePathPrefix(opts.in) : undefined;
    if (prefix && corpus.graph && !corpus.concepts.some(c => c.material && c.sources.some(p => pathUnderPrefix(p, prefix)))) assertPrefixIndexed(corpus.graph, prefix);
    const structuralOutcome = corpus.graph ? structural(query, corpus.graph, opts.limit ?? 8, prefix) : null;
    if (structuralOutcome?.result)
        return askFromCorpus(root, query, opts, corpus, undefined, structuralOutcome);
    const candidates = await xerjCandidates(outDir, query, corpus.graph, opts);
    // A structural fallthrough is reused, not recomputed, by both lexical passes.
    let result = askFromCorpus(root, query, opts, corpus, candidates.ids, structuralOutcome);
    if (candidates.ids && !result.hits.length) {
        result = askFromCorpus(root, query, opts, corpus, undefined, structuralOutcome);
        candidates.reason = "no ranked candidates";
    }
    if (candidates.ids || candidates.reason)
        result.searchBackend = { name: candidates.ids && !candidates.reason ? "xerj" : "builtin",
            ...(candidates.reason ? { fallback: candidates.reason } : {}) };
    return result;
}

function askFromCorpus(root, query, opts, corpus, candidateIds, structuralOutcome) {
    const limit = opts.limit ?? 8;
    const graphRank = opts.graphRank ?? true;
    const fileFirst = opts.fileFirst ?? true;
    // The production path uses bounded file scoring plus an exact baseline top lock.
    // Internal/raw callers can still request the baseline by disabling
    // file-first selection. A top lock is projected only on a file-first list.
    const fileTopLock = opts.fileTopLock ?? fileFirst;
    const fileComplement = (opts.fileComplement ?? false) || fileTopLock;
    // Normalized ONCE, up front, and this value used everywhere below
    // (validation, filtering, structural). `ask --in frontend/` must work exactly
    // like `--in frontend` — `scopeLabel`/the footer's own `--in <scope>/`
    // suggestion always includes the slash, so rejecting it would make the tool's
    // own suggested next command fail — and `--in frontend\sub` must work too,
    // because that is what a Windows shell's tab-completion produces.
    const inPrefix = opts.in ? normalizePathPrefix(opts.in) : undefined;
    // `--in` validated up front, before any mode runs.
    if (inPrefix && corpus.graph && !corpus.concepts.some(c => c.material && c.sources.some(p => pathUnderPrefix(p, inPrefix))))
        assertPrefixIndexed(corpus.graph, inPrefix);
    let result;
    if (corpus.graph) {
        const outcome = structuralOutcome ?? structural(query, corpus.graph, limit, inPrefix);
        if (outcome && "result" in outcome) {
            result = outcome.result;
        }
        else {
            result = lexical(query, corpus, limit, graphRank, inPrefix, fileFirst, fileComplement, fileTopLock, opts.includeRankingMetadata ?? false, candidateIds);
            // A structural-intent query that couldn't be answered structurally still
            // gets a prominent note on the lexical fallback result — never silent.
            if (outcome && "fallthroughNote" in outcome) {
                result.note = result.note ? `${outcome.fallthroughNote}\n${result.note}` : outcome.fallthroughNote;
            }
        }
    }
    else {
        result = lexical(query, corpus, limit, graphRank, inPrefix, fileFirst, fileComplement, fileTopLock, opts.includeRankingMetadata ?? false, candidateIds);
    }
    const materialDocs = corpus.concepts.filter(c => c.material);
    const materialById = new Map(materialDocs.map(c => [c.slug, c]));
    const backlinks = new Map();
    for (const c of materialDocs) for (const ref of c.references) {
        const links = backlinks.get(ref.pointer) ?? new Set();
        links.add(c.pointer); backlinks.set(ref.pointer, links);
    }
    const materialHits = [...result.hits, ...(result.ranking?.groups.flatMap(g => g.hits) ?? [])];
    for (const hit of materialHits) {
        if (hit.material && opts.source) hit.code = materialById.get(hit.material.id)?.extractedText;
        if (backlinks.has(hit.pointer)) hit.related = [...new Set([...(hit.related ?? []), ...backlinks.get(hit.pointer)])];
    }
    if (opts.source) {
        const sourceHits = result.ranking ? new Set([
            ...materialHits,
            ...result.ranking.groups.flatMap((group) => group.baselineHits ?? []),
            ...result.ranking.baseline.map((entry) => entry.hit),
        ]) : result.hits;
        inlineSource(root, sourceHits, corpus.graph, opts.full ?? false);
        // The pack is truly substitutive only in retriever mode (spans inlined), so
        // the "vs reading whole files" estimate is only honest here.
        result.saved = baselineFor(result.hits, corpus.graph);
        // What the team decided about the code this pack just inlined. Read from the
        // local cache only — `ask` is on the agent's hot path and must never wait on
        // the network; the local Brain worker refreshes it separately.
        const applied = attachBrainRules(root, result.hits, corpus.graph);
        if (applied.length)
            result.rules = applied;
    }
    return result;
}
/** Rules for this answer's symbols, or [] when the repo has no brain linked,
 * the cache is missing, or nothing overlaps. Never throws: a broken link must
 * degrade to the code-only answer grafly gave before a brain existed. */
function attachBrainRules(root, hits, graph) {
    try {
        if (!readLink(root))
            return [];
        const cache = readRulesCache(root);
        if (!cache?.rules?.length)
            return [];
        return rulesForPointers(hits.map((h) => h.pointer), cache.rules, graph);
    }
    catch {
        return [];
    }
}
/** Signatures-only view of one file, straight from the wiring graph — the
 * cheapest way to understand a file's API surface (~10× less than reading it).
 * `file` is matched as an exact repo-relative path, then as a basename. */
export function skeleton(dir, file, opts = {}) {
    const outDir = contextDirFor(resolve(dir), opts.contextDir);
    const graph = loadGraphCached(outDir);
    if (!graph)
        return { file, entries: [], note: "no wiring graph — run `grafly build` first" };
    let defs = graph.nodes.filter((n) => n.kind !== "file" && n.path === file);
    if (!defs.length) {
        const matches = new Set(graph.nodes.filter((n) => n.path === file || n.path.endsWith(`/${file}`)).map((n) => n.path));
        if (matches.size > 1)
            return { file, entries: [], note: `ambiguous — matches: ${[...matches].sort().join(", ")}` };
        const [path] = matches;
        if (path)
            defs = graph.nodes.filter((n) => n.kind !== "file" && n.path === path);
    }
    if (!defs.length)
        return { file, entries: [], note: "no definitions indexed for this file" };
    const startLine = (span) => Number(span.match(/^L(\d+)/)?.[1] ?? 0);
    defs.sort((a, b) => startLine(a.span) - startLine(b.span));
    return {
        file: defs[0].path,
        entries: defs.map((n) => ({
            name: n.name,
            kind: n.kind,
            span: n.span,
            signature: n.signature,
            summary: n.summary?.split("\n")[0].trim() || undefined,
        })),
        saved: savingsFor(graph, [defs[0].path]),
    };
}
function declaresName(signature, kind, name) {
    const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^\\w$])${escape(kind)}\\s+${escape(name)}(?![\\w$])`).test(signature);
}
/** Render a {@link SkeletonResult} as compact markdown. */
export function formatSkeleton(r) {
    const head = `grafly skeleton — ${r.file}`;
    if (!r.entries.length)
        return `${head}\n\n${r.note ?? "no definitions."}\n`;
    const lines = r.entries.map((e) => {
        const sum = e.summary ? ` — ${e.summary}` : "";
        // A signature that declares the name right after its kind ("function f(a)")
        // is printed once, not after a second copy of both. A name that only
        // appears elsewhere in it ("function(f, g)") keeps the explicit fields.
        if (e.signature && declaresName(e.signature, e.kind, e.name))
            return `- ${e.span}  ${e.signature}${sum}`;
        const sig = e.signature ? `  ${e.signature}` : "";
        return `- ${e.span}  ${e.kind} ${e.name}${sig}${sum}`;
    });
    const body = `${head}\n${lines.join("\n")}`;
    return withSavings(body, r.saved) + "\n";
}
/** Rough tokens for a byte length (≈ 4 chars/token; good enough for an estimate). */
function toTokens(chars) {
    return Math.round(chars / 4);
}
/** Render an {@link AskResult} as a compact markdown context pack. */
/** Text output lists this many `related` pointers per hit; `--json` keeps them all. */
const RELATED_SHOWN = 6;
export function formatAsk(r) {
    const backend = r.searchBackend ? `; ${r.searchBackend.name}${r.searchBackend.fallback ? ` fallback: ${r.searchBackend.fallback}` : ""}` : "";
    const head = `grafly ask — "${r.query}"  (${r.mode}${backend})`;
    // The note prints as its own prominent line(s) right under the header —
    // above every hit — so a loud structural-fallthrough note (or the
    // no-structural-edges / no-lexical-match note) can never be missed by only
    // being embedded inline in the header parenthetical. Only a genuine
    // fallthrough/warning line (from `fallthroughNoteFor`, always prefixed
    // "structural index:") gets the ⚠ marker; the benign structural header note
    // ("callers / references of X" / "outgoing edges from X") prints plain —
    // it's informational, not a warning.
    const noteBlock = r.note
        ? r.note
            .split("\n")
            .map((l) => (l.startsWith("structural index:") ? `⚠ ${l}` : l))
            .join("\n")
        : "";
    if (r.hits.length === 0) {
        return `${head}\n\n${noteBlock || "no matches."}${escalationNudge(r)}\n`;
    }
    const lines = noteBlock ? [head, "", noteBlock, ""] : [head, ""];
    if (r.mode === "structural") {
        for (const h of r.hits) {
            const tail = h.snippet ? ` — ${h.snippet}` : "";
            lines.push(`- ${h.symbolKind ? h.symbolKind + " " : ""}${h.title} ${h.pointer} (${h.relation})${tail}`);
            if (h.code)
                lines.push("", "```", h.code, "```", "");
        }
    }
    else {
        r.hits.forEach((h, i) => {
            // Multi-scope results label each hit with its sub-project (root scope
            // "" stays unlabeled) so a reviewer can tell WHICH codebase answered.
            const label = r.scopes && h.scope ? `[${h.scope}/] ` : "";
            if (h.kind === "symbol") {
                const calls = (h.caller ? ` ← ${h.caller}` : "") + (h.callee ? ` → ${h.callee}` : "");
                const pointer = h.fileSpan ? `${h.pointer}:${h.fileSpan}` : h.pointer;
                lines.push(`${i + 1}. ${label}${h.title} ${pointer}${calls}`);
            } else {
                lines.push(`${i + 1}. ${label}${h.title}  [${h.kind}]`);
                lines.push(`   ${h.pointer}`);
            }
            if (h.snippet)
                lines.push(`   ${h.snippet}`);
            if (h.related?.length) {
                const more = h.related.length - RELATED_SHOWN;
                lines.push(`   related: ${h.related.slice(0, RELATED_SHOWN).join(", ")}${more > 0 ? ` (+${more} more; --json lists all)` : ""}`);
            }
            if (h.code)
                lines.push("", "```", h.code, "```");
            lines.push("");
        });
        lines.push(...scopeFooterLines(r));
    }
    // Before `body` is joined, so the rules text is counted in the savings line
    // below rather than claimed as free.
    if (r.rules?.length)
        lines.push(...formatRules(r.rules));
    const body = lines.join("\n").trimEnd();
    const savings = askSavingsLine(r, body);
    return (savings ? `${savings}\n\n${body}` : body) + escalationNudge(r) + "\n";
}
/** When a lexical `ask` returns thin/no results, the productive next move is a
 * different TOOL, not a re-phrased ask — re-asking is the "over-ask" trap that
 * inflates cost. Surface the escalation in the output so the agent switches to
 * grep/skeleton/callers instead. Silent when the result is already rich (>3
 * hits) or in structural mode (a resolved who-calls IS the answer). */
function escalationNudge(r) {
    if ((r.mode !== "lexical" && r.mode !== "empty") || r.hits.length > 3)
        return "";
    const n = r.hits.length;
    return (`\n\n[grafly] ${n === 0 ? "no hits" : `only ${n} hit${n === 1 ? "" : "s"}`} — don't re-ask with new wording; switch tool: ` +
        "`grafly grep \"<literal>\"` for every occurrence · `grafly skeleton <file>` for a file's full API · `grafly callers <symbol>` for who-uses.");
}
/** The one-line token-saving estimate `ask` prepends in retriever mode, so the
 * agent gets the number for free in the tool output — no extra work on its end.
 * `packChars` is measured from the rendered body: exactly what the agent reads.
 * Header, not footer, for the reason documented on `withSavings`: a trailing
 * line dies to `head -N` and to host output truncation. */
function askSavingsLine(r, body) {
    if (!r.saved || r.saved.baselineChars <= 0)
        return "";
    const pack = toTokens(body.length);
    const base = toTokens(r.saved.baselineChars);
    if (base <= pack)
        return ""; // no saving to claim (tiny files); stay quiet
    const saved = base - pack;
    const pct = Math.round((saved / base) * 100);
    return (`[grafly] tokens saved ≈ ${saved.toLocaleString()} (${pct}%) — this pack ≈ ` +
        `${pack.toLocaleString()} tok vs reading the ${r.saved.files} source file(s) whole ≈ ` +
        `${base.toLocaleString()} tok. Estimate (baseline = those files read in full).` +
        savingsTurnNudge(saved));
}
/** Multi-scope footer: answers a reviewer's two questions — "which
 * sub-projects did this pack come from?" (`matched in:`, displayed-hit counts,
 * biggest first) and "did anything else match that I should know about?"
 * (`also matched:` for scopes gated out of fusion, with the flag to narrow).
 * Empty (zero output) whenever the result isn't a federated multi-scope one. */
function scopeFooterLines(r) {
    if (!r.scopes)
        return [];
    const perScope = new Map();
    for (const h of r.hits)
        if (h.scope !== undefined)
            perScope.set(h.scope, (perScope.get(h.scope) ?? 0) + 1);
    const parts = [...perScope]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([s, c]) => `${scopeLabel(s)} (${c})`);
    const out = parts.length ? [`matched in: ${parts.join(" · ")}`] : [];
    for (const m of r.scopes.alsoMatched)
        out.push(`also matched: ${scopeLabel(m.scope)} — narrow with --in ${scopeLabel(m.scope)}`);
    return out;
}
import safePath from "../util/safe-path.cjs";
