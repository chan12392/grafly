import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { graftCliPath } from './claude/paths.js';
import { getNpmViewVersion, readCurrentVersion } from './cli-meta.js';
import { readJson, writeJsonAtomic } from './util/state.js';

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
export function runningVersion() {
    try {
        return readCurrentVersion(import.meta.url);
    }
    catch {
        return '0.0.0';
    }
}
/** How long a registry answer is considered current. A day: graft ships far less
 * often than that, and this is a nudge, not a security update. */
export const UPDATE_TTL_MS = 24 * 60 * 60 * 1000;
/* -------------------------------------------------------------------------- */
/* version comparison                                                         */
/* -------------------------------------------------------------------------- */
/** Numeric-dotted compare of the release part only (`1.2.3-beta.1` → `1.2.3`).
 * Prerelease ordering doesn't matter here: the only question either caller asks
 * is "is the thing on npm ahead of what's on disk", and a prerelease that
 * compares equal simply produces no nudge. */
export function compareVersions(a, b) {
    const parts = (v) => String(v).split('-')[0].split('.').map((n) => Number(n) || 0);
    const pa = parts(a);
    const pb = parts(b);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const d = (pa[i] ?? 0) - (pb[i] ?? 0);
        if (d !== 0)
            return d < 0 ? -1 : 1;
    }
    return 0;
}
export function isNewer(candidate, current) {
    if (!candidate)
        return false;
    return compareVersions(candidate, current) > 0;
}
/** Machine-global, not per-repo: "what's the latest graft" is one fact, and a
 * dev with twelve repos should cost the registry one request a day, not twelve. */
export function updateCachePath(home = homedir()) {
    return join(home, '.grafly', 'update-check.json');
}
export function readUpdateCache(home) {
    return readJson(updateCachePath(home));
}
function writeUpdateCache(cache, home) {
    try {
        writeJsonAtomic(updateCachePath(home), cache);
    }
    catch { /* unwritable home — skip */ }
}
/**
 * The `graft _update-check` command body: hit the registry, store the answer.
 * Runs in a detached child so nothing user-facing ever waits on the network.
 */
export function refreshUpdateCache(home, now = Date.now()) {
    const res = getNpmViewVersion();
    const cache = { latest: res.ok ? (res.version ?? null) : null, checkedAt: now };
    writeUpdateCache(cache, home);
    return cache;
}
/** True when the cached answer is missing or older than the TTL. */
export function needsRefresh(cache, now = Date.now()) {
    return !cache || typeof cache.checkedAt !== 'number' || now - cache.checkedAt >= UPDATE_TTL_MS;
}
/**
 * Kick off a background registry check if the cache has gone stale. Touches
 * `checkedAt` first so concurrent callers (and a child that dies) don't spawn a
 * fetch per invocation. Never waits, never throws.
 *
 * Only called from long-lived or already-slow contexts (a CLI command)
 * — never from a hook, which reads the cache and nothing else.
 */
export function maybeRefreshInBackground(home, now = Date.now()) {
    if (!process.env.GRAFLY_NPM_PACKAGE)
        return false; // registry checks are disabled unless explicitly configured
    const cache = readUpdateCache(home);
    if (!needsRefresh(cache, now))
        return false;
    writeUpdateCache({ latest: cache?.latest ?? null, checkedAt: now }, home);
    try {
        const child = spawn(process.execPath, [graftCliPath(), '_update-check'], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
        });
        child.unref();
        return true;
    }
    catch {
        return false; // no spawn (sandbox, ENOMEM) — the nudge just uses the old cache
    }
}
/** One line, or nothing. Nothing is the common case — don't spend context on
 * "you're up to date". */
export function formatUpdateNudge(current, latest) {
    if (!isNewer(latest, current))
        return null;
    const source = process.env.GRAFLY_NPM_PACKAGE
        ? `run \`npm i -g ${process.env.GRAFLY_NPM_PACKAGE}@latest\``
        : "update from the Git repository";
    return `⬆ grafly ${current} → ${latest} available: ${source} (restart your agent after).`;
}
