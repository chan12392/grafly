/**
 * Build `.grafly/.graph/wiring.json` from a code repository.
 *
 * Tier-1 is deterministic: discover supported source files, extract definitions
 * and calls, resolve edges, then write the graph and complete lexical sidecar.
 * Tier-2 optionally enriches definitions with summaries/crux.
 *
 * Step 2 is memoized per file (`extract-cache.ts`): a file whose bytes haven't
 * moved replays its last parse instead of re-running tree-sitter, so a rebuild
 * costs ~the files that changed. Everything after extraction still runs over the
 * whole node set, so an incremental build's output is byte-identical to a cold
 * one.
 */
import { readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { walkRepo } from "../ingest/fs.js";
import { contextDirFor, ensureGitignored, ensureSearchable } from "../context/node-file.js";
import { extractFile, languageLabelOf, languageOf, missingNativePackages, nativeReady } from "./extract.js";
import { extractGeneric, fallbackLangOf, genericLangOf, warmGenericGrammars } from "./generic.js";
import { containerLangOf, extractContainer, warmContainerGrammars } from "./container.js";
import { contentHash } from "../util/id.js";
import { relPosix } from "../util/paths.js";
import { readSourceFile } from "../util/source.js";
import { emptyExtractCache, readExtractCache, writeExtractCache, } from "./extract-cache.js";
import { writeFingerprint } from "./fingerprint.js";
import { seedGraph } from "./seed.js";
import { filterByOnlyDirs, listSourceStats, normalizeExtensions } from "./source-files.js";
import { resolveEdges } from "./resolve.js";
import { enrichGraph } from "./enrich.js";
import { readGraph, writeGraph, wiringPath } from "./write.js";
import { writeCards, writeIndex, writeCovers } from "./cards.js";
import { writeAskIndex } from "../ask/index-file.js";
import { discoverScopes, scopeOf } from "./scopes.js";
import { syncXerj } from "../search/xerj.js";
import { buildMaterials } from "../materials/index.js";
export { listSourceFiles } from "./source-files.js";
/** One dispatch table for build and check, including unavailable native bindings. */
export function tierOf(path) {
    const native = languageOf(path);
    const lang = native && nativeReady(native) ? native : null;
    const container = native ? null : containerLangOf(path);
    const standIn = native && !lang ? native
        : container && !nativeReady(container.inner) ? container.inner : null;
    const generic = lang || container ? null : standIn ? fallbackLangOf(standIn) : genericLangOf(path);
    return { lang, container, generic, standIn, via: standIn ? `wasm:${standIn}` : undefined };
}
export async function warmGrammarsFor(paths) {
    const tiers = paths.map(tierOf);
    await warmGenericGrammars(tiers.flatMap(t => [t.generic?.name, t.standIn].filter(Boolean)));
    await warmContainerGrammars(tiers.map(t => t.container?.name).filter(Boolean));
}
/** Minimum non-file node count for a discovered sub-scope to stand on its own
 * (over-split guard 3). A scope with fewer nodes than this is folded into the
 * root scope — node counts aren't known until after the graph is assembled,
 * so this runs here rather than in `discoverScopes`. */
const MIN_SCOPE_NODES = 5;
/** Guard 5: merge scopes with too few non-file nodes into the root scope, then
 * re-apply the canonical single-scope collapse (rule 6) if only root is left. */
function applyMinSubstanceGuard(scopes, nodes) {
    if (scopes.length <= 1)
        return scopes;
    const counts = new Map();
    for (const scope of scopes)
        counts.set(scope.prefix, 0);
    for (const node of nodes) {
        if (node.kind === "file")
            continue;
        const scope = scopeOf(node.path, scopes);
        counts.set(scope.prefix, (counts.get(scope.prefix) ?? 0) + 1);
    }
    const kept = scopes.filter((s) => s.prefix === "" || (counts.get(s.prefix) ?? 0) >= MIN_SCOPE_NODES);
    if (kept.length === 0)
        return [{ prefix: "", label: "", markers: [] }];
    if (kept.length === 1 && kept[0].prefix === "") {
        return [{ prefix: "", label: "", markers: kept[0].markers }];
    }
    return kept;
}
/** Every Go module in the repo: each `go.mod`'s declared `module` path and the repo
 * directory it lives in (posix, `.` for the root). Found anywhere in the tree, so a
 * monorepo whose module is in a subdir (e.g. `backend/go.mod`) resolves too. Lets edge
 * resolution map Go import paths to in-repo files.
 *
 * `repoFiles` is buildGraph's single enumeration, which already carries root's
 * persisted `--include-dir` override — so a `go.mod` living under an included
 * dir (e.g. `build/go.mod`) is found here exactly when its `.go` files are
 * indexed, and its intra-module imports resolve. */
function readGoModules(root, repoFiles) {
    const mods = [];
    for (const f of repoFiles) {
        if (basename(f) !== "go.mod")
            continue;
        try {
            const m = readFileSync(f, "utf8").match(/^\s*module\s+(\S+)/m);
            if (!m)
                continue;
            const rel = relPosix(root, dirname(f));
            mods.push({ module: m[1], dir: rel === "" ? "." : rel });
        }
        catch {
            /* unreadable go.mod — skip this module */
        }
    }
    return mods;
}
export async function buildGraph(dir, opts = {}) {
    const root = resolve(dir);
    const outDir = contextDirFor(root, opts.contextDir);
    // Enumerate once: source extraction, scope discovery, and Go module
    // resolution must agree on the same Git-ignore-aware working-tree view —
    // including the repo's persisted directory and submodule choices.
    // A caller that just enumerated the tree (the refresh probe) hands its walk in.
    const walked = opts.repoFiles ?? walkRepo(root);
    const onlyDirs = opts.onlyDirs && opts.onlyDirs.length > 0 ? new Set(opts.onlyDirs) : undefined;
    const repoFiles = filterByOnlyDirs(walked, root, onlyDirs);
    const extensions = normalizeExtensions(opts.extensions);
    const files = listSourceStats(root, outDir, repoFiles, undefined, extensions);
    const discoveredScopes = discoverScopes(root, repoFiles);
    const nodes = [];
    const rawEdges = [];
    const sources = new Map();
    /** Display labels, not grammars — `.mjs` is parsed as typescript but reported as
     * javascript, or the banner claims a repo's JavaScript went unindexed. */
    const langs = new Set();
    const errors = [];
    // In a git worktree there is nothing to reuse *yet* — `graft/` is gitignored, so
    // git never checked it out — but the parent checkout's graph is one directory away.
    // Copy it in before reading the priors below and this build is incremental and
    // keeps its paid-for summaries, instead of being a cold parse of the whole repo.
    // No-ops everywhere else, including on an explicit cold build (`reuse: false`).
    const seed = opts.reuse === false ? { seeded: false } : seedGraph(root, { contextDir: opts.contextDir });
    // Tier-1 memo: unchanged files replay their last parse. `entries` is rebuilt
    // from scratch each run and keyed only by files currently on disk, so deletions
    // fall out of both the cache and the fingerprint with no separate pruning pass.
    const priorExtract = opts.reuse === false ? emptyExtractCache() : readExtractCache(outDir);
    const entries = {};
    let parsed = 0;
    let reused = 0;
    // Warm WASM grammars, including native stand-ins and container wrappers,
    // before the synchronous extraction loop.
    await warmGrammarsFor(files.map(f => f.abs));
    const nativeFallback = new Set();
    files.forEach((f, i) => {
        const { abs, rel, ...stat } = f;
        opts.onProgress?.({ phase: "parse", index: i, total: files.length, file: rel });
        // Depth tier (hand-written, native grammar) if a language claims the file;
        // otherwise the breadth tier (generic tags.scm over a WASM grammar).
        const { lang, container, generic, standIn, via } = tierOf(abs);
        if (standIn)
            nativeFallback.add(standIn);
        const label = languageLabelOf(abs) ?? container?.name ?? generic?.name ?? "unknown";
        const cached = priorExtract.files[rel];
        // Every file is read and hashed, every build — only the *parse* is memoized.
        // The tempting optimization is to trust the probe's stat and skip
        // the read too, but then `graft build` inherits the probe's blind spot: on a
        // filesystem with coarse mtime granularity, a same-length edit inside the same
        // second is invisible, so `graft check` reports drift (it always re-hashes) and
        // the `graft build` it tells you to run refuses to repair it — forever. A stat
        // may decide whether a *query* bothers rebuilding; it may not decide what the
        // rebuild itself looks at. Reading is ~0.05ms/file against the ~4.6ms parse
        // this still skips.
        let source;
        try {
            source = readSourceFile(abs);
        }
        catch (err) {
            const message = `${rel}: ${err instanceof Error ? err.message : String(err)}`;
            errors.push(message);
            // Record it anyway (with the stat we do have) so the freshness probe's
            // fast path doesn't report this file as new on every single query.
            entries[rel] = { ...stat, hash: "", nodes: [], rawEdges: [], error: message };
            return;
        }
        if (source === null) {
            // Unsupported encoding (UTF-16BE) — a skip, never an error: recorded with
            // an empty entry so the freshness probe doesn't treat it as new every run.
            entries[rel] = { ...stat, hash: "", nodes: [], rawEdges: [] };
            return;
        }
        const hash = contentHash(source);
        if (cached && hash === cached.hash && !cached.error && cached.via === via) {
            entries[rel] = { ...cached, ...stat };
            sources.set(rel, source);
            reused++;
            nodes.push(...cached.nodes);
            rawEdges.push(...cached.rawEdges);
            langs.add(label);
            return;
        }
        parsed++;
        try {
            const { nodes: fileNodes, rawEdges: fileEdges } = lang
                ? extractFile(rel, source, lang)
                : container
                    ? extractContainer(rel, source, container)
                    : extractGeneric(rel, source, generic.name);
            nodes.push(...fileNodes);
            rawEdges.push(...fileEdges);
            sources.set(rel, source);
            langs.add(label);
            entries[rel] = { ...stat, hash, nodes: fileNodes, rawEdges: fileEdges, via };
        }
        catch (err) {
            const message = `${rel}: parse failed — ${err instanceof Error ? err.message : String(err)}`;
            errors.push(message);
            entries[rel] = { ...stat, hash, nodes: [], rawEdges: [], error: message, via };
        }
    });
    // Persist the memo BEFORE enrichment, because `enrichGraph` mutates these very
    // node objects (summary/crux/summary_state) and the cache must only ever hold
    // pristine Tier-1 output — otherwise a replayed node would arrive pre-enriched
    // and a cold build and an incremental build could disagree. The meaning layer
    // has its own cache (wiring.json itself, keyed on body_hash); this one is
    // strictly about not re-parsing.
    writeExtractCache(outDir, {
        ...emptyExtractCache(),
        files: entries,
    });
    const ambiguousCalls = [];
    const edges = resolveEdges(nodes, rawEdges, { goModules: readGoModules(root, repoFiles), dropped: ambiguousCalls });
    // Guard 5 (minimum-substance): node counts aren't known until nodes are
    // assembled, so the merge-tiny-scopes-into-root guard runs here.
    const scopes = applyMinSubstanceGuard(discoveredScopes, nodes);
    // Assemble the graph BEFORE the meaning pass, so the crux pass can checkpoint it to
    // disk periodically (#128): crux/summary mutate node objects in place and never
    // change the node/edge SET, so `meta` stays valid; the opt-in LSP pass below is the
    // only thing that adds edges, and it runs before the final write.
    const graph = {
        meta: {
            version: 1,
            nodeCount: nodes.length,
            edgeCount: edges.length,
            languages: [...langs].sort(),
            extensions,
            scopes,
            ...(onlyDirs ? { onlyDirs: [...onlyDirs] } : {}),
        },
        nodes,
        edges,
        // Call sites dropped because the bare name resolves ambiguously — kept
        // OUT of edges (precision) but recorded so `callers` can surface the
        // undercount instead of reporting "no indexed callers" in silence.
        ...(ambiguousCalls.length ? { ambiguousCalls } : {}),
    };
    // graph.json is its own Tier-2 cache: fold in the prior meaning layer so an
    // unchanged body is never re-summarized (and a Tier-1-only run never wipes it).
    // Read BEFORE the first checkpoint can overwrite wiring.json.
    const prior = readGraph(wiringPath(outDir));
    const priorById = new Map((prior?.nodes ?? []).map((n) => [n.id, n]));
    let sidecarWritten = false;
    const meaning = await enrichGraph(nodes, priorById, sources, {
        summarizer: opts.summarizer,
        concurrency: opts.concurrency,
        onProgress: ({ index, total, node }) => opts.onProgress?.({ phase: "enrich", index, total, file: node }),
        // Periodic durability flush of partial crux; the next run folds it back in by
        // body_hash, so an interrupted --deep run never repays the crux it computed.
        // The first flush writes the traversal sidecar for this build's node/edge set;
        // later ones only touch it, since crux never changes the projected fields.
        checkpoint: () => { writeGraph(graph, outDir, { traverse: sidecarWritten ? "touch" : "write" }); sidecarWritten = true; },
    });
    errors.push(...meaning.errors);
    // Opt-in compiler-grade enrichment (adds lsp_resolved call edges in place).
    // Runs on the assembled graph so callee positions map back to nodes; never
    // touches the extraction cache (Tier-1 stays pristine, cold==incremental).
    if (opts.lsp) {
        const { enrichWithLsp } = await import("./lsp/enrich.js");
        const r = await enrichWithLsp(graph, root);
        graph.meta.edgeCount = graph.edges.length;
        opts.onProgress?.({ phase: "enrich", index: r.added, total: r.queried, file: `lsp:${r.server ?? "none"}` });
    }
    const graphPath = writeGraph(graph, outDir);
    // Materials retain their own provenance; mentions never enter the AST call graph.
    const materials = await buildMaterials(root, outDir, repoFiles, graph, { vision: opts.vision });
    errors.push(...materials.errors.map(error => `materials: ${error}`));
    // `ask`'s token/IDF sidecar — moves per-query corpus tokenization to build
    // time (~45% of query time on a 32k-node graph, profiled). Lives in the
    // cache dir; `ask` falls back to live tokenization when it's absent/stale.
    // Best-effort: wiring.json is already on disk at this point, so a sidecar
    // write failure (e.g. an unwritable cache dir) must not abort cards/index/
    // covers below — record it and keep going, same as other recoverable errors.
    //
    // MUST pass the in-memory `graph` here, never a re-read of wiringPath(outDir):
    // `writeGraph` strips `body_text` from what it serializes (dead weight once
    // this sidecar exists), so the nodes on disk no longer carry it — only this
    // in-memory object, still holding what `extractFile` populated, does.
    try {
        writeAskIndex(outDir, graph);
    }
    catch (err) {
        errors.push(`ask-index: ${err instanceof Error ? err.message : String(err)}`);
    }
    // The fingerprint claims exactly one thing: "the graph on disk was built from
    // these source bytes." Nothing about the projections below — which is why it is
    // safe to write here, and why `graphOnly` builds (the query path, which stops
    // right after this line) are still recorded as fresh.
    writeFingerprint(outDir, entries, opts.onlyDirs, extensions);
    // Only a previously connected local backend receives this derived index.
    // Failed sync leaves its old generation stale; queries use local retrieval.
    // The query path (`graphOnly`, run after every edit) defers it: `ask` re-syncs
    // a stale generation itself, so edits between asks skip a full re-index each.
    if (!opts.graphOnly) {
        try {
            await syncXerj(root, outDir);
        }
        catch (err) {
            errors.push(`xerj: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    // Tier-2 passive surface: project the nodes into per-file markdown cards, and
    // refresh the INDEX roster. Pure projection — no LLM, no network.
    //
    // Skipped entirely on the query path (`graphOnly`). Retrieval answers from
    // wiring.json and the ask sidecar; the markdown surface is for humans and for
    // the agent's own greps, and it is rebuilt by an explicit `graft build` — which
    // is what the Claude Code `Stop` hook already runs at the end of a turn. Keeping
    // it off the query path is what makes a refresh cheap, leaves the repo untouched
    // (`ensureGitignored` writes `.gitignore`, which a read has no business doing),
    // and means a failure here can never be triggered by a query.
    let cardStats = { written: 0, pruned: 0, files: [] };
    if (!opts.graphOnly) {
        // The graph is a local, regenerable cache — make sure git ignores it. Cheap and
        // idempotent, so a fresh clone's first build self-ignores.
        ensureGitignored(root, outDir);
        // …and that gitignoring it doesn't hide the cards from search: ripgrep honours
        // .gitignore, so without this the cards can never be grepped, which is the one
        // way an agent was supposed to stumble onto them.
        ensureSearchable(root, outDir);
        cardStats = writeCards(graph, outDir);
        writeIndex(outDir, cardStats.files);
        // Backfill concept nodes with their `covers:` symbol/file:line list (the
        // OKF↔Wiring link). No-op when there are no concept nodes (a $0 build).
        writeCovers(graph, outDir);
    }
    const byKind = {};
    for (const n of nodes)
        byKind[n.kind] = (byKind[n.kind] ?? 0) + 1;
    const byRelation = {};
    for (const e of edges)
        byRelation[e.relation] = (byRelation[e.relation] ?? 0) + 1;
    return {
        contextDir: outDir,
        graphPath,
        cards: cardStats.written,
        files: files.length,
        parsed,
        reused,
        seededFrom: seed.from,
        nodes: nodes.length,
        edges: edges.length,
        byKind,
        byRelation,
        languages: [...langs].sort(),
        meaning,
        ...(nativeFallback.size ? { nativeFallback: { languages: [...nativeFallback].sort(), packages: missingNativePackages(nativeFallback) } } : {}),
        materials,
        structuralErrors: errors.length - meaning.errors.length - materials.errors.length,
        errors,
    };
}
