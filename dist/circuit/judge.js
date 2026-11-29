import { relative, sep } from "node:path";
import { stripOrdinals } from "../graph/traverse.js";

const KIND_WORDS = {
    method: ["method", "methods"],
    function: ["function", "func", "fn"],
    class: ["class"],
    type: ["type", "interface", "struct", "enum"],
    file: ["file"],
};

function tokens(s) {
    return s.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1);
}

/**
 * id → edge-touch count, built once per judgeSymbols call. Scoring each
 * candidate by scanning graph.edges is O(matches × edges) — 44M scans for
 * 300 matches on a 144k-edge graph (12s). One pass + lookup is O(edges). */
function degreeMap(graph) {
    const m = new Map();
    for (const e of graph.edges) {
        m.set(e.source, (m.get(e.source) || 0) + 1);
        m.set(e.target, (m.get(e.target) || 0) + 1);
    }
    return m;
}

/** Per-candidate feature vector for (query, node) over the graph.
 * cwdTokens = tokens of the caller's cwd dir relative to the repo root
 * (empty Set when cwd is outside the repo — feature stays 0 for all). */
export function matchFeatures(graph, query, node, deg, cwdTokens) {
    const q = query.toLowerCase();
    const dot = q.lastIndexOf(".");
    const hasQualifier = dot > 0;
    const tail = hasQualifier ? q.slice(dot + 1) : q;
    const prefix = hasQualifier ? q.slice(0, dot) : "";

    // Strip mint-time `~N` ordinals like resolveSymbol does, so a `C.m`
    // query scores `#C~2.m` the same as `#C.m` — it resolved, it should feature.
    const hashIdx = node.id.indexOf("#");
    const lowerId = (hashIdx === -1 ? node.id : node.id.slice(0, hashIdx + 1) +
        stripOrdinals(node.id.slice(hashIdx + 1))).toLowerCase();
    const qualifiedTail = hasQualifier &&
        (lowerId.endsWith("#" + q) || lowerId.endsWith("." + q));
    const exactName = node.name.toLowerCase() === tail;

    // Query qualifier tokens (e.g. "cache" in "Cache.get") vs path tokens —
    // the file/dir a symbol lives in is graft's version of same_file.
    const pTokens = new Set(tokens(node.path));
    const qPrefix = new Set(tokens(prefix));
    let overlap = 0;
    for (const t of qPrefix) if (pTokens.has(t)) overlap++;
    const pathOverlap = qPrefix.size ? overlap / qPrefix.size : 0;

    const degree = deg.get(node.id) ?? 0;

    const qTokens = new Set(tokens(q));
    let kindHit = 0;
    for (const [kind, words] of Object.entries(KIND_WORDS)) {
        if (words.some((w) => qTokens.has(w)) &&
            node.kind.toLowerCase().includes(kind.slice(0, 4))) {
            kindHit = 1;
        }
    }

    // Vendored/artifact paths systematically win a degree-only ranking —
    // libraries are the most-connected code. Measured on merlection_3d:
    // 38/40 ambiguous bare-name queries ranked a site-packages or
    // qa-artifacts symbol top-1. The penalty exists so project source
    // outranks vendored duplicates of the same name.
    const vendored = VENDORED_PATH.test(node.path) ? 1 : 0;

    // Test files answer "how is X exercised" queries; for a bare symbol
    // query the production definition is usually the intent. Mild penalty —
    // unlike vendored, a test match can still be the right answer.
    const testPath = TEST_PATH.test(node.path) ? 1 : 0;

    // cwd affinity: running `callers close` from inside rhino_plugin/
    // almost certainly means ChatSection.close, not a distant file's.
    // The caller's location IS query context — bare names carry no other.
    let cwdAffinity = 0;
    if (cwdTokens?.size) {
        const dir = node.path.slice(0, node.path.lastIndexOf("/"));
        const dTokens = new Set(tokens(dir));
        let hit = 0;
        for (const t of cwdTokens) if (dTokens.has(t)) hit++;
        cwdAffinity = hit / cwdTokens.size;
    }

    return {
        qualified_tail: qualifiedTail ? 1 : 0,
        exact_name: exactName ? 1 : 0,
        path_overlap: pathOverlap,
        degree: Math.min(Math.log1p(degree) / 3, 1),
        kind_hint: kindHit,
        vendored,
        test_path: testPath,
        cwd_affinity: cwdAffinity,
        bias: 1,
    };
}

/** Dependency/artifact trees whose symbols are copies, not the answer. */
const VENDORED_PATH = /site-packages|dist-packages|node_modules|__pycache__|\/vendor\/|_vendor|third_party|\.venv|\/venv\/|qa-artifacts|frozen-gate|\/staging\/|backup/i;
/** Test files — penalized mildly for bare-name intent. */
const TEST_PATH = /(^|\/)test[s]?_|_test\.|(^|\/)tests?\/|\.test\.|\.spec\.|test_[^/]*\.py$/i;

/** Tokens of `cwd` relative to `root` — the caller's location as query
 * context. Empty when cwd is outside the repo (feature-neutral). */
export function cwdContextTokens(root, cwd) {
    const rel = relative(root, cwd).split(sep).join("/");
    if (!rel || rel.startsWith(".."))
        return new Set();
    return new Set(tokens(rel));
}

/** Prefer explicit query evidence. Graph popularity cannot resolve a tie. */
export function judgeSymbols(graph, query, matches, ctx) {
    const degrees = degreeMap(graph);
    const ranked = matches.map(node => {
        const features = matchFeatures(graph, query, node, degrees, ctx?.cwdTokens);
        const evidence = features.qualified_tail + features.exact_name + features.path_overlap + features.cwd_affinity
            + (1 - features.vendored) + (1 - features.test_path);
        return { node, features, score: evidence + features.degree, evidence };
    }).sort((a, b) => b.score - a.score || b.features.degree - a.features.degree ||
        a.node.id.localeCompare(b.node.id));
    const gap = ranked.length > 1 ? ranked[0].score - ranked[1].score : null;
    const [first, ...peers] = ranked;
    const confident = !!first && peers.every(peer => first.evidence > peer.evidence);
    return { ranked, gap, verdict: confident ? "confident" : "abstain",
        reason: confident ? "query_evidence" : "equivalent_query_evidence", model_sha256: null };
}
