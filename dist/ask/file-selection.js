/**
 * Project an existing ranking through file-first round-robin selection.
 *
 * The input MUST already be in baseline rank order. Map insertion order makes
 * the first pass exactly the baseline first-occurrence order of groups; later
 * passes expose additional spans only after every group has contributed its
 * leader. Concepts can participate without pretending to be source files by
 * receiving singleton group keys.
 *
 * Values are returned by identity and are never mutated.
 */
export function fileFirstRoundRobin(ranked, limit = Number.POSITIVE_INFINITY) {
    const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : Number.POSITIVE_INFINITY;
    if (cap === 0)
        return [];
    const grouped = new Map();
    for (const candidate of ranked) {
        const queue = grouped.get(candidate.group);
        if (queue) {
            // Every other known group emits a leader before this additional value.
            if (queue.length < cap - grouped.size + 1)
                queue.push(candidate.value);
        } else {
            grouped.set(candidate.group, [candidate.value]);
            if (grouped.size === cap)
                break;
        }
    }
    return roundRobinQueues([...grouped.values()], cap);
}
/** Project already-grouped queues directly. Unlike {@link fileFirstRoundRobin}
 * this does not flatten and rebuild a grouping map, so a file-aware ranker can
 * stop as soon as `limit` hits without materializing every tail span twice. */
export function roundRobinQueues(queues, limit = Number.POSITIVE_INFINITY) {
    const cap = Number.isFinite(limit)
        ? Math.max(0, Math.floor(limit))
        : Number.POSITIVE_INFINITY;
    if (cap === 0)
        return [];
    const out = [];
    let active = queues;
    const tails = [];
    for (let depth = 0; active.length; depth += 1) {
        let remaining = 0;
        for (const queue of active) {
            const length = queue.length;
            if (depth >= length)
                continue;
            out.push(queue[depth]);
            if (out.length >= cap)
                return out;
            // Compact surviving queues in order, behind the iteration cursor.
            if (depth + 1 < length)
                tails[remaining++] = queue;
        }
        tails.length = remaining;
        active = tails;
    }
    return out;
}
