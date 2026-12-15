/**
 * Serialize a {@link GraphV1} to `<contextDir>/.graph/wiring.json`.
 *
 * The wiring graph lives in a hidden `.graph/` subdir because it is machine-only:
 * the agent never greps or reads it — it reaches the wiring data through the
 * per-file markdown cards (grep) and the `ask` tool (edge traversal). Output is
 * sorted (nodes by id, edges by source/relation/target) and carries no
 * timestamps, so rebuilding an unchanged repo produces a byte-identical file and
 * git diffs stay minimal.
 */
import { mkdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { readJson } from "../util/state.js";
import safePath from "../util/safe-path.cjs";
/** Hidden subdir under the context dir that holds machine-only graph artifacts. */
export const GRAPH_DIR = ".graph";
export const GRAPH_FILE = "wiring.json";
/** Slim traversal sidecar: callers/grep consume only id/name/kind/path/span
 * (+ origin, chars, ambiguousCalls) and edges — signature/summary/crux are the
 * bulk of wiring.json bytes at scale, so they stay out of this file. */
export const TRAVERSE_FILE = "wiring-traverse.json";
/** Absolute path to the wiring graph for a context dir: `<dir>/.graph/wiring.json`. */
export function wiringPath(outDir) {
    return join(outDir, GRAPH_DIR, GRAPH_FILE);
}
export function traversePath(outDir) {
    return join(outDir, GRAPH_DIR, TRAVERSE_FILE);
}
/**
 * Read an existing wiring graph for use as the Tier-2 cache. Returns null when the
 * file is absent or unparseable (a fresh build, or a corrupt file we'll replace).
 */
export function readGraph(path) {
    try {
        const graph = readJson(path);
        return graph && Array.isArray(graph.nodes) && Array.isArray(graph.edges)
            && graph.nodes.every(n => n && typeof n.id === "string" && typeof n.kind === "string" && typeof n.path === "string")
            && graph.edges.every(e => e && typeof e.source === "string" && typeof e.target === "string" && typeof e.relation === "string") ? graph : null;
    }
    catch {
        return null;
    }
}
/**
 * `opts.traverse === "touch"` keeps the existing sidecar and only bumps its mtime
 * past the new wiring.json. Valid only when the caller knows the node/edge set and
 * the projected fields are unchanged since the sidecar was written — the crux
 * checkpoints, which rewrite summaries in place, are that case. Re-projecting an
 * identical sidecar there doubled every checkpoint's bytes on large graphs.
 */
export function writeGraph(graph, outDir, opts = {}) {
    const sorted = {
        ...graph,
        nodes: [...graph.nodes].sort((a, b) => a.id.localeCompare(b.id)).map(stripBodyText),
        edges: [...graph.edges].sort(edgeOrder),
    };
    const path = wiringPath(outDir);
    safePath.assertNoSymlinks(path);
    mkdirSync(dirname(path), { recursive: true });
    // Atomic write (temp + rename): the crux pass now checkpoints wiring.json
    // periodically (#128), and a --deep run is exactly what gets killed mid-flush
    // (SIGTERM/CI timeout/laptop sleep). A partial writeFileSync would leave a
    // truncated, unparseable graph; rename swaps it in atomically on the same fs.
    //
    // Exclusive random scratch names, removed on failure — the same discipline
    // `writeJsonAtomic` (util/state.ts) documents: a fixed name lets a concurrent
    // build (a manual `graft build` racing the refresh child) write the same scratch
    // file and hand the loser a corrupt graph, and a failed rename would otherwise
    // leave a full-size orphan behind that nothing ever cleans up.
    const tmp = `${path}.${randomUUID()}.tmp`;
    try {
        writeFileSync(tmp, JSON.stringify(sorted, null, 2) + "\n", { flag: 'wx' });
        renameSync(tmp, path);
        if (opts.traverse === "touch")
            touchTraverse(sorted, traversePath(outDir), path);
        else
            writeTraverseAtomic(sorted, traversePath(outDir));
    }
    catch (e) {
        try {
            rmSync(tmp, { force: true });
        }
        catch {
            /* nothing more we can do */
        }
        throw e;
    }
    return path;
}
/** Project the fields the traversal surfaces (callers/grep/trace) read —
 * everything else stays in wiring.json only. */
function traverseNode(n) {
    const out = { id: n.id, name: n.name, kind: n.kind, path: n.path, span: n.span, origin: n.origin };
    if (n.kind === "file") out.body_hash = n.body_hash;
    if (n.chars !== undefined)
        out.chars = n.chars;
    return out;
}
function touchTraverse(sorted, path, wiring) {
    try {
        // loadTraverseCached trusts the sidecar only when its mtime >= wiring.json's.
        // The rename stamps wiring.json at sub-millisecond precision while Date.now()
        // is whole milliseconds, so "now" can land just below it in the same tick:
        // round past the wiring mtime instead.
        const at = Math.max(Date.now(), Math.ceil(statSync(wiring).mtimeMs) + 1) / 1000;
        utimesSync(path, at, at);
    }
    catch {
        writeTraverseAtomic(sorted, path); // missing sidecar: write it after all
    }
}
/** Same temp+rename discipline as the wiring write above — a killed --deep
 * checkpoint must not leave a half-written sidecar behind. */
function writeTraverseAtomic(sorted, path) {
    safePath.assertNoSymlinks(path);
    const slim = {
        nodes: sorted.nodes.map(traverseNode),
        edges: sorted.edges.map((e) => ({ source: e.source, relation: e.relation, target: e.target, ...(e.callLine ? { callLine: e.callLine } : {}) })),
        ...(sorted.ambiguousCalls ? { ambiguousCalls: sorted.ambiguousCalls } : {}),
    };
    const tmp = `${path}.${randomUUID()}.tmp`;
    try {
        writeFileSync(tmp, JSON.stringify(slim, null, 2) + "\n", { flag: 'wx' });
        renameSync(tmp, path);
    }
    catch (e) {
        try {
            rmSync(tmp, { force: true });
        }
        catch {
            /* nothing more we can do */
        }
        throw e;
    }
}
/**
 * Drop `body_text` from the SERIALIZED copy of a node — it is ~65% of
 * wiring.json's bytes on a large graph, and every byte of it is already
 * duplicated in the `ask` sidecar (`.cache/ask-index.json`), tokenized, which
 * is the only place anything reads it from. Callers must pass this the
 * in-memory graph BEFORE this stripped copy is produced (see `build.ts`:
 * `writeAskIndex` runs on the original `graph` object, never on a re-read of
 * this slimmed file) — this function never mutates the input node.
 */
function stripBodyText(node) {
    if (node.body_text === undefined)
        return node;
    const { body_text: _body_text, ...rest } = node;
    return rest;
}
function edgeOrder(a, b) {
    return (a.source.localeCompare(b.source) ||
        a.relation.localeCompare(b.relation) ||
        a.target.localeCompare(b.target));
}
