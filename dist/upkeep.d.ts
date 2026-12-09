export {
    runningVersion, UPDATE_TTL_MS, compareVersions, isNewer, updateCachePath, readUpdateCache,
    refreshUpdateCache, needsRefresh, maybeRefreshInBackground, formatUpdateNudge, type UpdateCache,
} from './update-check.js';
/** Schedule opt-in local mining without waiting for the model. */
export declare function maybeRefreshBrainRules(repo: string, now?: number): boolean;
/**
 * The subset of `graft init`'s flags a refresh has to replay.
 *
 * Without these, an auto-refresh would install things the user explicitly
 * declined: someone who ran `graft init --no-global` (or `--no-hooks`, or
 * `--no-statusline`) said "keep out of `~/.codex`" / "leave my statusline
 * alone", and a later session silently writing there would be graft overriding a
 * decision rather than maintaining one. Absent from an older stamp → all true,
 * which is what plain `graft init` does.
 */
export interface WiringOpts {
    /** false → never write outside the repo (`--no-global`). */
    global: boolean;
    /** false → skip hook installation (`--no-hooks`). */
    hooks: boolean;
    /** false → skip Claude Code statusLine (`--no-statusline` / GRAFT_NO_STATUSLINE). */
    statusline: boolean;
}
export declare const DEFAULT_WIRING_OPTS: WiringOpts;
/** An older stamp has no `opts`; a plain `graft init` wired everything. */
export declare function wiringOpts(stamp: WiringStamp | null): WiringOpts;
export interface WiringStamp {
    /** The graft version whose `init` wrote this repo's agent files. */
    version: string;
    /** Host ids that were wired, so a refresh re-writes exactly those and never
     * silently adopts an agent the user declined in the picker. */
    hosts: string[];
    /** The init flags to replay — see {@link WiringOpts}. */
    opts?: Partial<WiringOpts>;
    at: string;
}
/** Under `graft/.cache/`, beside the other derived state: git-ignored, per-clone,
 * and cheap to lose — a missing stamp just means one idempotent refresh. */
export declare function stampPath(repo: string): string;
export declare function readStamp(repo: string): WiringStamp | null;
export declare function writeStamp(repo: string, version: string, hosts: string[], opts?: Partial<WiringOpts>, at?: string): void;
/**
 * Which agents this repo is *already* wired for, read off disk rather than
 * re-detected. Detection answers "which editors does this machine have"; for a
 * refresh we need "which files did a previous init actually write" — otherwise
 * installing Windsurf once would silently add graft rules to every repo.
 */
export declare function wiredHostIds(repo: string): string[];
export interface WiringRefresh {
    from: string;
    to: string;
    hosts: string[];
    /** True when the refresh included writes outside the repo (`~/.codex/`), so the
     * caller can say so — a session changing machine-wide config should be visible. */
    global: boolean;
}
/**
 * Re-run init's writes when the stamp and the running binary disagree.
 *
 * Deliberately narrow: it refreshes the hosts already wired, replays the flags
 * that init was given, never builds the graph (this runs at session start — a
 * rebuild there would stall the agent's first turn), and no-ops when the repo has
 * no graft wiring at all.
 */
export declare function reconcileWiring(repo: string, current: string, deps: {
    wired?: (repo: string) => string[];
    rewrite: (repo: string, hosts: string[], opts: WiringOpts) => void;
}): WiringRefresh | null;
export declare function formatWiringRefresh(r: WiringRefresh | null): string | null;
