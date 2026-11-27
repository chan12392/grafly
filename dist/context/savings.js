import { formatDollars } from './price.js';
/** Rough tokens for a byte length (≈ 4 chars/token; good enough for an estimate). */
export function toTokens(chars) {
    return Math.round(chars / 4);
}
/** path → char size, from the file nodes the build sized. Skips nodes with no
 * `chars` (pre-upgrade graphs), so an old index just yields a smaller baseline
 * rather than a wrong one. */
function fileSizes(graph) {
    const m = new Map();
    for (const n of graph.nodes)
        if (n.kind === 'file' && typeof n.chars === 'number')
            m.set(n.path, n.chars);
    return m;
}
/** Baseline = whole size of the distinct `paths`, summed from file-node sizes.
 * Returns undefined when not a single path has a known size — the caller then
 * omits the estimate instead of claiming a bogus one. */
export function savingsFor(graph, paths) {
    const sizes = fileSizes(graph);
    let baselineChars = 0;
    let files = 0;
    for (const p of new Set(paths)) {
        const c = sizes.get(p);
        if (c === undefined)
            continue;
        baselineChars += c;
        files++;
    }
    return files > 0 ? { files, baselineChars } : undefined;
}
/**
 * The blended input rate this session is paying, in $/Mtok, or null when nobody
 * has measured one.
 *
 * Process-level because it is a process-level fact: one CLI invocation answers
 * one query for one session, and the alternative — threading a rate through
 * `withSavings` and all seven of its callers — would put a billing parameter in
 * the signature of every retrieval formatter for no gain. Set by the CLI's
 * `noteQuery`, which already resolves the repo
 * root; unset everywhere else, which is why every consumer treats null as
 * "report tokens only" rather than as zero.
 */
let inputRateUsdPerMtok = null;
/** Tell this module what an input token costs here. Null clears it, and so does
 * anything that isn't a positive finite number — a NaN from a zero-denominator
 * rate must render as "no dollars known", never as `$NaN` in the agent's face. */
export function setInputRate(usdPerMtok) {
    inputRateUsdPerMtok =
        typeof usdPerMtok === 'number' && Number.isFinite(usdPerMtok) && usdPerMtok > 0
            ? usdPerMtok
            : null;
}
/** Turn estimates for free-form replies, including the measured dollar value when available.
 * Keep this text distinct from the savings header parsed by PostToolUse. */
export function savingsTurnNudge(savedTokens) {
    const value = inputRateUsdPerMtok !== null && savedTokens > 0
        ? ` (~${formatDollars(savedTokens * inputRateUsdPerMtok / 1_000_000)} at the measured input rate)`
        : '';
    return `${value} Free-form replies: sum 🌱 estimates once. Exact-format replies: omit the tally.`;
}
/** The one-line savings estimate for a command's text output, so the agent gets
 * the number for free — no extra tool call. `body` is the exact rendered output
 * the agent reads (the pack). Returns "" when there's nothing honest to claim:
 * no baseline, or the output isn't actually smaller than reading the files
 * (tiny files, where the pointers cost more than the source). */
export function savingsLine(body, saved) {
    if (!saved || saved.baselineChars <= 0)
        return '';
    const pack = toTokens(body.length);
    const base = toTokens(saved.baselineChars);
    if (base <= pack)
        return '';
    const delta = base - pack;
    const pct = Math.round((delta / base) * 100);
    return (`[grafly] tokens saved ≈ ${delta.toLocaleString()} (${pct}%) — this output ≈ ` +
        `${pack.toLocaleString()} tok vs reading the ${saved.files} file(s) it covers whole ≈ ` +
        `${base.toLocaleString()} tok (estimate).` +
        savingsTurnNudge(delta));
}
/**
 * Sum every `[grafly] tokens saved ≈ N` footer in a blob of text — the reader
 * half of {@link savingsLine}, kept next to the writer so the two never drift.
 * A single blob can carry several (an agent that made two graft calls in one
 * turn); the nudge from `savingsTurnNudge` deliberately omits the pattern, so its example
 * text is not miscounted here.
 */
export function sumSavingsFooters(text) {
    let total = 0;
    for (const m of text.matchAll(/\[(?:grafly|graft)\] tokens saved ≈ ([\d,]+)/gi)) {
        total += Number(m[1].replace(/,/g, '')) || 0;
    }
    return total;
}
/** Render `body` with the savings line on TOP.
 *
 * Deliberately a header, not a footer: agents routinely pipe Grafly through
 * `head -N` (and hosts truncate long tool output from the end), which silently
 * ate the number and, with it, the PostToolUse accumulator that feeds the
 * statusline's `~N tok saved`. Every clipper keeps the head, so the number
 * survives. Emitted once — a second copy at the bottom would be double-counted
 * by that accumulator's `matchAll`. */
export function withSavings(body, saved) {
    const line = savingsLine(body, saved);
    return line ? `${line}\n\n${body}` : body;
}
