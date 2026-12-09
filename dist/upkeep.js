/**
 * Self-maintenance: keeping an installed graft, and the wiring it wrote, current.
 *
 * Two independent kinds of staleness, both invisible to the user today:
 *
 *   1. **Binary staleness** — they installed once and never upgraded. `graft
 *      version` would tell them, but nobody runs it. So we keep a cached,
 *      machine-global registry answer and let every entry point surface a
 *      one-line nudge from it.
 *
 *   2. **Wiring staleness** — `graft init` copies hooks, shims, skill text and
 *      rule files INTO the repo. `npm i -g` replaces the binary but touches none
 *      of them, so a repo wired by 0.7 keeps 0.7's prompts and 0.7's hook
 *      timeouts forever (see the comment on `promptAskTimeout`, which exists
 *      only to work around exactly this). A version stamp written next to the
 *      graph lets any entry point notice the skew and re-run the writes.
 *
 * Everything here is fail-soft by construction: it runs inside hooks, where a
 * throw is a broken session, and it must
 * never block on the network — the registry is only ever read from cache, and
 * the refresh happens in a detached child.
 *
 * Called from all three hosts' entry points so no editor is left out:
 *   • Claude Code   — `session-start` hook (src/claude/hooks.ts)
 *   • Cursor/Codex  — session-start hook, and any CLI command
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, writeJsonAtomic, cacheDir } from './util/state.js';
import { HOSTS } from './hosts/registry.js';
import { START } from './hosts/sections.js';
import { scheduleLocalBrain } from './brain/local.js';
export {
    runningVersion, UPDATE_TTL_MS, compareVersions, isNewer, updateCachePath, readUpdateCache,
    refreshUpdateCache, needsRefresh, maybeRefreshInBackground, formatUpdateNudge,
} from './update-check.js';
/** Schedule opt-in local mining without waiting for the model. */
export function maybeRefreshBrainRules(repo, now = Date.now()) {
    return scheduleLocalBrain(repo, now);
}
export const DEFAULT_WIRING_OPTS = { global: true, hooks: true, statusline: true };
/** An older stamp has no `opts`; a plain `graft init` wired everything. */
export function wiringOpts(stamp) {
    return { ...DEFAULT_WIRING_OPTS, ...(stamp?.opts ?? {}) };
}
/** Under `graft/.cache/`, beside the other derived state: git-ignored, per-clone,
 * and cheap to lose — a missing stamp just means one idempotent refresh. */
export function stampPath(repo) {
    return join(cacheDir(repo), 'wiring-stamp.json');
}
export function readStamp(repo) {
    return readJson(stampPath(repo));
}
export function writeStamp(repo, version, hosts, opts = {}, at = new Date().toISOString()) {
    try {
        writeJsonAtomic(stampPath(repo), {
            version,
            hosts: [...hosts].sort(),
            opts: { ...DEFAULT_WIRING_OPTS, ...opts },
            at,
        });
    }
    catch { /* unwritable graft/ — a refresh will just be retried next session */ }
}
/**
 * Which agents this repo is *already* wired for, read off disk rather than
 * re-detected. Detection answers "which editors does this machine have"; for a
 * refresh we need "which files did a previous init actually write" — otherwise
 * installing Windsurf once would silently add graft rules to every repo.
 */
export function wiredHostIds(repo) {
    const ids = [];
    const helpers = join(repo, '.claude', 'helpers');
    if (existsSync(join(helpers, 'grafly-hooks.cjs')) || existsSync(join(helpers, 'graft-hooks.cjs')))
        ids.push('claude');
    for (const host of HOSTS) {
        const path = join(repo, host.relPath);
        if (!existsSync(path))
            continue;
        // A shared file (AGENTS.md, GEMINI.md) counts only if graft's fenced section
        // is in it — the user may own the file for entirely unrelated reasons.
        if (host.kind === 'section') {
            try {
                if (!readFileSync(path, 'utf8').includes(START))
                    continue;
            }
            catch {
                continue;
            }
        }
        ids.push(host.id);
    }
    return ids;
}
/**
 * Re-run init's writes when the stamp and the running binary disagree.
 *
 * Deliberately narrow: it refreshes the hosts already wired, replays the flags
 * that init was given, never builds the graph (this runs at session start — a
 * rebuild there would stall the agent's first turn), and no-ops when the repo has
 * no graft wiring at all.
 */
export function reconcileWiring(repo, current, deps) {
    try {
        const stamp = readStamp(repo);
        if (stamp && stamp.version === current)
            return null;
        // The stamp is the record of *intent* (what the picker chose); disk is the
        // fallback for repos wired before stamps existed. Union, not just disk:
        // otherwise a host whose rule file went missing — deleted by hand, lost to a
        // merge, or clobbered by another tool — is silently dropped from every future
        // refresh, and that file is precisely what a refresh exists to restore.
        const onDisk = (deps.wired ?? wiredHostIds)(repo);
        const hosts = [...new Set([...(stamp?.hosts ?? []), ...onDisk])].sort();
        if (hosts.length === 0)
            return null; // never wired here — not our business
        const opts = wiringOpts(stamp);
        deps.rewrite(repo, hosts, opts);
        writeStamp(repo, current, hosts, opts);
        return { from: stamp?.version ?? 'unwired', to: current, hosts, global: opts.global };
    }
    catch {
        return null; // a refresh is an optimization; never fail the caller over it
    }
}
export function formatWiringRefresh(r) {
    if (!r)
        return null;
    // Name the out-of-repo writes explicitly: those are machine-wide and shared by
    // every repo, so a user seeing this line should not have to guess what moved.
    const scope = r.global && r.hosts.includes('agents') ? " (including this machine's ~/.codex config)" : '';
    return `· grafly refreshed this repo's agent wiring${scope} (written by ${r.from}, now ${r.to}): ${r.hosts.join(', ')}.`;
}
