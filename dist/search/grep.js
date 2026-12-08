/**
 * `graft grep` core: regex search over the graph's indexed files, with hits
 * grouped by their innermost enclosing symbol and ranked by incoming-edge
 * count (coupling) — a grep that answers "which of these hits matters",
 * because plain `grep -rn` gives no way to tell a hit inside a
 * heavily-depended-on function from one inside dead code.
 *
 * Pure I/O + regex, no CLI concerns: `grep-cli.ts` formats this into
 * human text and wires the CLI command; the workspace path renders the same
 * shape.
 */
import { isAbsolute, relative, resolve, sep } from "node:path";
import { realpathSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { WALK_RELATIONS } from "../graph/relations.js";
import { assertPrefixIndexed, pathUnderPrefix } from "../graph/scopes.js";
import { normalizePathPrefix } from "../util/paths.js";
import { savingsFor } from "../context/savings.js";
import { readSourceFile } from "../util/source.js";
const DEFAULT_MAX_HITS = 300;
const MAX_HIT_TEXT = 160;
const SPAN_RE = /^L(\d+)-L(\d+)$/;
function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function spanBounds(span) {
    const m = SPAN_RE.exec(span);
    if (!m)
        return null;
    return { start: Number(m[1]), end: Number(m[2]) };
}
/** Each file's symbol nodes, sorted ascending by span start — the order
 * `enclosingSymbol` scans in to find the innermost containing span. One pass
 * over the nodes, not one per searched file. */
function symbolsByFile(graph) {
    const byPath = new Map();
    for (const n of graph.nodes) {
        if (n.kind === "file")
            continue;
        const b = spanBounds(n.span);
        if (!b)
            continue;
        let list = byPath.get(n.path);
        if (!list)
            byPath.set(n.path, list = []);
        list.push({ node: n, start: b.start, end: b.end });
    }
    for (const list of byPath.values())
        list.sort((a, b) => a.start - b.start);
    return byPath;
}
/** Innermost symbol containing `line`: among spans that contain it, the one
 * with the greatest start line. Symbols are pre-sorted ascending by start,
 * so the last containing match seen wins, and the scan can stop as soon as
 * a span starts after `line` — nothing later in the sort can contain it. */
function enclosingSymbol(symbols, line) {
    let found = null;
    for (const s of symbols) {
        if (s.start > line)
            break;
        if (line <= s.end)
            found = s.node;
    }
    return found;
}
/** Incoming WALK_RELATIONS edge count per target id — one pass over
 * `graph.edges`, computed once per call and shared across every hit. */
function computeInDegree(graph) {
    const deg = new Map();
    for (const e of graph.edges) {
        if (!WALK_RELATIONS.has(e.relation))
            continue;
        deg.set(e.target, (deg.get(e.target) ?? 0) + 1);
    }
    return deg;
}
function toSymbolRef(n) {
    const hash = n.id.indexOf("#");
    return { id: n.id, name: hash >= 0 ? n.id.slice(hash + 1) : n.name, kind: n.kind, path: n.path, span: n.span };
}
export function compareGrepGroups(a, b) {
    return Number(!!b.exactDefinition) - Number(!!a.exactDefinition) ||
        b.inDegree - a.inDegree || a.path.localeCompare(b.path);
}
export function grepGraph(graph, repoRoot, pattern, opts = {}) {
    if (pattern.length > 4096) throw new Error("Search pattern exceeds 4096 characters");
    const maxHits = opts.maxHits ?? DEFAULT_MAX_HITS;
    const source = opts.fixed ? escapeRegExp(pattern) : pattern;
    const regex = new RegExp(source, opts.ignoreCase ? "i" : "");
    const inDegree = computeInDegree(graph);
    // Same segment-aware prefix rule as `ask --in` / `callers --in`, and the same
    // loud failure when it matches nothing — `--in` used to mean a bare substring
    // here and a path prefix there, so `--in src` also swept up `lib/mysrc/`.
    const inPrefix = opts.in ? normalizePathPrefix(opts.in) : undefined;
    if (inPrefix)
        assertPrefixIndexed(graph, inPrefix);
    const fileNodes = graph.nodes.filter((n) => n.kind === "file" && (inPrefix === undefined || pathUnderPrefix(n.path, inPrefix)));
    // Only an identifier literal has a corresponding declaration. General
    // regexes keep their original encounter-order cap and coupling ranking.
    const identifier = (opts.fixed ? /^[A-Za-z_$][\w$]*$/ : /^[A-Za-z_]\w*$/).test(pattern);
    const wholeName = identifier ? new RegExp(`(?<![\\w$])${escapeRegExp(pattern)}(?![\\w$])`, regex.flags) : null;
    const sameName = (name) => opts.ignoreCase ? name.toLowerCase() === pattern.toLowerCase() : name === pattern;
    const definitions = [], ordinary = [];
    let matched = 0;
    let truncatedFiles = 0;
    const symbolsByPath = symbolsByFile(graph);
    let base = null;
    try {
        base = realpathSync(repoRoot);
    }
    catch { } // unreadable root: every file below counts as unreadable
    const control = new Int32Array(new SharedArrayBuffer(4));
    // A regex without metacharacters has the same bounded matching cost as
    // --fixed. Keep the worker deadline for every actual regex expression.
    const literal = opts.fixed || source === escapeRegExp(pattern);
    const worker = literal ? null : new Worker(new URL("./grep-worker.js", import.meta.url), {
        execArgv: [], workerData: { source, flags: regex.flags, control }, resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    worker?.on("error", () => {}); // A failed worker is bounded by the same deadline.
    let remaining = 2000;
    try {
    for (const file of fileNodes) {
        let text;
        try {
            // Graph paths cannot grant access outside the checkout, including through links.
            if (base === null)
                throw new Error("unreadable root");
            const path = realpathSync(resolve(base, file.path));
            const rel = relative(base, path);
            if (isAbsolute(file.path) || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
                truncatedFiles++;
                continue;
            }
            const decoded = readSourceFile(path);
            if (decoded === null) {
                truncatedFiles++; // unsupported encoding (e.g. UTF-16BE) — same posture as unreadable
                continue;
            }
            text = decoded;
        }
        catch {
            truncatedFiles++;
            continue;
        }
        const symbols = symbolsByPath.get(file.path) ?? [];
        const starts = new Map();
        if (identifier) for (const { node, start } of symbols) {
            if (sameName(node.name.split('.').at(-1))) starts.set(start, node);
        }
        const lines = text.split(/\r?\n/);
        let matches;
        if (worker) {
            const started = performance.now();
            matches = new Uint8Array(new SharedArrayBuffer(lines.length));
            Atomics.store(control, 0, 0);
            worker.postMessage({ lines, matches: matches.buffer });
            const waited = Atomics.wait(control, 0, 0, remaining);
            remaining -= performance.now() - started;
            if (waited === "timed-out" || Atomics.load(control, 0) !== 1)
                throw new Error("Regular expression search exceeded its time budget; use --fixed or a simpler pattern");
        }
        for (let i = 0; i < lines.length; i++) {
            const raw = lines[i];
            if (!(matches ? matches[i] : regex.test(raw)))
                continue;
            matched++;
            const lineNo = i + 1;
            const definition = starts.get(lineNo);
            const exact = definition && wholeName.test(raw);
            if (definitions.length + ordinary.length >= maxHits) {
                if (!exact || !ordinary.length) continue;
                ordinary.pop();
            }
            const hit = { line: lineNo, text: raw.trim().slice(0, MAX_HIT_TEXT) };
            const sym = exact ? definition : enclosingSymbol(symbols, lineNo);
            (exact ? definitions : ordinary).push({ sym, path: file.path, hit });
        }
    }
    } finally { void worker?.terminate(); }
    const groups = new Map();
    for (const batch of [definitions, ordinary]) {
        for (const { sym, path, hit } of batch) {
            const key = sym ? sym.id : `file:${path}`;
            if (!groups.has(key)) groups.set(key, {
                symbol: sym ? toSymbolRef(sym) : null, path, inDegree: inDegree.get(sym?.id) ?? 0,
                ...(batch === definitions ? { exactDefinition: true } : {}), hits: [],
            });
            groups.get(key).hits.push(hit);
        }
    }
    const collected = definitions.length + ordinary.length;
    const sortedGroups = [...groups.values()].sort(compareGrepGroups);
    return {
        pattern,
        filesSearched: fileNodes.length,
        totalHits: collected,
        groups: sortedGroups,
        truncated: { files: truncatedFiles, hits: matched - collected },
        saved: savingsFor(graph, sortedGroups.map((g) => g.path)),
    };
}
