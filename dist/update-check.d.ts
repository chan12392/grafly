/**
 * The version of the graft package this code was loaded from.
 *
 * Resolved from *this* module rather than the caller's: `readCurrentVersion`
 * looks one level up from the module URL it's given, which lands on the package
 * root for `dist/update-check.js` but misses entirely for `dist/claude/hooks.js`.
 * Every caller asking here instead of passing its own
 * `import.meta.url` is what keeps the hook from reading
 * `0.0.0` and re-initing on every single session.
 */
export declare function runningVersion(): string;
/** How long a registry answer is considered current. A day: graft ships far less
 * often than that, and this is a nudge, not a security update. */
export declare const UPDATE_TTL_MS: number;
/** Numeric-dotted compare of the release part only (`1.2.3-beta.1` → `1.2.3`).
 * Prerelease ordering doesn't matter here: the only question either caller asks
 * is "is the thing on npm ahead of what's on disk", and a prerelease that
 * compares equal simply produces no nudge. */
export declare function compareVersions(a: string, b: string): number;
export declare function isNewer(candidate: string | null | undefined, current: string): boolean;
export interface UpdateCache {
    /** Latest version seen on npm, or null when the last fetch failed. */
    latest: string | null;
    /** Epoch ms of the last *attempt* — written by the parent before it spawns the
     * fetch, so a repeatedly-failing fetch can't make every command spawn a child. */
    checkedAt: number;
}
/** Machine-global, not per-repo: "what's the latest graft" is one fact, and a
 * dev with twelve repos should cost the registry one request a day, not twelve. */
export declare function updateCachePath(home?: string): string;
export declare function readUpdateCache(home?: string): UpdateCache | null;
/**
 * The `graft _update-check` command body: hit the registry, store the answer.
 * Runs in a detached child so nothing user-facing ever waits on the network.
 */
export declare function refreshUpdateCache(home?: string, now?: number): UpdateCache;
/** True when the cached answer is missing or older than the TTL. */
export declare function needsRefresh(cache: UpdateCache | null, now?: number): boolean;
/**
 * Kick off a background registry check if the cache has gone stale. Touches
 * `checkedAt` first so concurrent callers (and a child that dies) don't spawn a
 * fetch per invocation. Never waits, never throws.
 *
 * Only called from long-lived or already-slow contexts (a CLI command)
 * — never from a hook, which reads the cache and nothing else.
 */
export declare function maybeRefreshInBackground(home?: string, now?: number): boolean;
/** One line, or nothing. Nothing is the common case — don't spend context on
 * "you're up to date". */
export declare function formatUpdateNudge(current: string, latest: string | null | undefined): string | null;
