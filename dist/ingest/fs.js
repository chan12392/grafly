/**
 * Filesystem walking used by `init`/`check` to enumerate a repo's source files.
 */
import { spawnSync } from "../util/subprocess.js";
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { materialKind, MAX_MATERIAL_BYTES } from "./material-types.js";
import { readFollowNestedRepos, readFollowSubmodules, readIncludeDirs } from "../util/state.js";
/** Directories that are dependency/build output, never source. */
export const SKIP_DIRS = new Set([
    "node_modules",
    "dist",
    "build",
    // The underscore spelling that Sphinx, CMake, Jekyll and the OCaml tools all
    // emit. Left out, a materialized build tree lands in the graph as ordinary
    // source: one repo here indexed 4,484 files of vendored WordPress against 121
    // hand-written ones, and queries slowed enough that the prompt hook's budget
    // could no longer fit them. `--include-dir _build` remains the way back in.
    "_build",
    "out",
    "target",
    "vendor",
    "coverage",
    "__pycache__",
    "venv",
]);
/** Files above this size are generated/vendored in practice, not hand-written code. */
export const MAX_FILE_BYTES = 1_000_000;
const fileLimit = path => materialKind(path) ? MAX_MATERIAL_BYTES : MAX_FILE_BYTES;
/**
 * Whether a directory named `name` should be skipped when walking a repo tree:
 * any dot-prefixed directory (`.git`, `.github`, `.vscode`, ...) or one of
 * {@link SKIP_DIRS} not named in `includes`. The single source of truth for
 * "is this dir source" — `skippedPath` and `walkFilesystem` below and the
 * git-child discovery in `graph/scopes.ts` share it, so they can never
 * independently drift on what counts as skippable.
 *
 * `includes` is the explicit, per-repo `graft build --include-dir` override
 * (persisted via `util/state.ts`'s `readIncludeDirs`, threaded in by each
 * caller) — a name in it is removed from the effective skip set for THIS
 * repo's walks. Absent/empty ≡ today's default behavior. It lifts only
 * graft's own skip list: in a Git repo, Git's ignore rules stay authoritative
 * (see {@link walkDir}).
 *
 * KNOWN LIMITATION: a dot-directory is skipped WHOLESALE and is NEVER
 * overridable, even via `includes` — unlike `SKIP_DIRS`, there is no path to
 * un-skip one. A repo that keeps real, hand-written source under a
 * dot-prefixed directory is out of scope.
 */
export function shouldSkipDir(name, includes) {
    if (name.startsWith("."))
        return true;
    if (includes?.has(name))
        return false;
    return SKIP_DIRS.has(name);
}
/** Directories bundlers write content-hashed chunks into. */
const BUNDLE_DIR = /^(?:assets|chunks|static)$/i;
/** `pixi-BuISOEwt.js`: a name, then an 8-character hash with a digit or an inner capital,
 * which a plain or capitalized word (`icon-Download.js`) lacks. */
const HASHED_FILE = /[-.](?=[\w-]*\d|[\w-]+[A-Z])[\w-]{8}\.(?:js|mjs|cjs|css)$/;
/**
 * Whether a root-relative path is bundler output that sits outside a `dist`-like
 * directory, such as a built app copied into a design folder. One such folder put
 * 1,927 minified chunks (99% of its graph) in front of 85 real files. Both the
 * directory and the hashed name must match: the name alone also hits hand-written
 * files. `--include-dir assets` (the matching directory's name) keeps them.
 */
export function isBundledAsset(path, includes) {
    const segments = path.replace(/\\/g, "/").split("/");
    return HASHED_FILE.test(segments.pop()) &&
        segments.some((name) => BUNDLE_DIR.test(name) && !includes?.has(name));
}
/**
 * Directory `walkDir` actually enumerates.
 *
 * `path.resolve` does not follow a symlink, and git discovers the repo from the
 * child cwd. Unwrap a symlink-to-directory once so the walk runs inside the
 * target. Ordinary directories stay as `resolve(dir)` — not `realpath` — so a
 * macOS `/var/folders/…` scratch path is the path the caller handed us.
 *
 * A broken symlink throws instead of the `scandir ENOENT` `readdirSync` would
 * raise after git fails. Internal symlink policy is not decided here.
 */
export function canonicalWalkRoot(dir) {
    const abs = resolve(dir);
    let st;
    try {
        st = lstatSync(abs);
    }
    catch {
        return abs;
    }
    if (!st.isSymbolicLink())
        return abs;
    let real;
    try {
        real = realpathSync(abs);
    }
    catch (err) {
        const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
        if (code === "ELOOP")
            throw new Error(`symbolic link loop: ${abs}`);
        throw new Error(`broken symbolic link: ${abs}`);
    }
    let realSt;
    try {
        realSt = statSync(real);
    }
    catch {
        throw new Error(`broken symbolic link: ${abs}`);
    }
    if (!realSt.isDirectory())
        return abs;
    return real;
}
function escapedCanonical(canonical, abs) {
    const rel = relative(canonical, abs);
    return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}
/** Keep emitted paths on the requested root so relative paths stay stable. */
function remapWalkPaths(requested, canonical, files) {
    if (requested === canonical)
        return files;
    const out = [];
    for (const abs of files) {
        if (escapedCanonical(canonical, abs))
            continue;
        const rel = relative(canonical, abs);
        if (rel === "")
            continue;
        out.push(join(requested, rel));
    }
    return out;
}
/**
 * Recursively list source files under `dir`. A directory symlink as the *input
 * root* is unwrapped once ({@link canonicalWalkRoot}); emitted paths are remapped
 * onto the caller-facing root so `relPosix` stays `src/foo.ts` rather than a
 * `../` escape through the physical path (macOS `/tmp` → `/private/tmp`).
 * Symlinks *inside* the tree are not followed: git still `lstat`s each listed
 * path, and the filesystem walk still requires `Dirent.isFile` / `isDirectory`.
 */
export function walkDir(dir, includes, opts = {}) {
    const requested = resolve(dir);
    const root = canonicalWalkRoot(requested);
    const files = (gitVisibleFiles(root, includes, opts) ?? walkFilesystem(root, includes))
        .filter((file) => !isBundledAsset(relative(root, file), includes));
    return remapWalkPaths(requested, root, files);
}
/** {@link walkDir} with the repository's persisted directory and submodule choices:
 * the one enumeration build, freshness probe and scope discovery all read. */
export function walkRepo(root) {
    const abs = resolve(root);
    return walkDir(abs, readIncludeDirs(abs), {
        followSubmodules: readFollowSubmodules(abs),
        followNestedRepos: readFollowNestedRepos(abs),
    });
}
/** Git's canonical working-tree file set, relative to `dir`. Tracked files are
 * deliberately included even when a later ignore rule matches them; `.gitignore`
 * only controls untracked files in Git, and graft follows the same contract. */
function gitVisibleFiles(dir, includes, opts = {}, traversal) {
    const root = resolve(dir);
    // The recursive path costs an extra `-t --stage` classification, so take it
    // only when at least one boundary-crossing opt-in is on. With both off the
    // walk is byte-for-byte the historical one.
    if (opts.followSubmodules !== true && opts.followNestedRepos !== true) {
        return gitVisibleFilesShallow(root, includes);
    }
    const state = traversal ?? { topRoot: root, activeRoots: new Set() };
    const rootKey = process.platform === "win32" ? root.toLowerCase() : root;
    if (state.activeRoots.has(rootKey))
        return [];
    state.activeRoots.add(rootKey);
    // Following uses `-t --stage` so one process can distinguish gitlinks from
    // tracked and untracked files. `-z` keeps either form safe for unusual paths.
    const result = spawnSync("git", ["ls-files", "-t", "--stage", "--cached", "--others", "--exclude-standard", "-z", "--"], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 64 * 1024 * 1024,
    });
    if (result.status !== 0 || result.error || typeof result.stdout !== "string") {
        state.activeRoots.delete(rootKey);
        return null;
    }
    // A path can have multiple stage records during a merge. Collapse those
    // records and remember if any of them identifies the path as a gitlink or as
    // a nested-clone boundary.
    const entries = new Map();
    for (const record of result.stdout.split("\0")) {
        if (!record)
            continue;
        if (record.length < 2 || record[1] !== " ")
            continue;
        const tag = record[0];
        const body = record.slice(2);
        let rel;
        let gitlink = false;
        let nested = false;
        if (tag === "?") {
            rel = body;
            // Git refuses to descend into a repository it does not own, so `--others`
            // collapses a nested clone to ONE trailing-slash directory entry while
            // every other untracked directory is expanded file by file. That slash is
            // the boundary marker — free, since this is the enumeration we already ran.
            if (rel.endsWith("/")) {
                nested = true;
                rel = rel.slice(0, -1);
            }
        }
        else {
            const tab = body.indexOf("\t");
            if (tab === -1)
                continue;
            gitlink = body.startsWith("160000 ");
            rel = body.slice(tab + 1);
        }
        if (!rel)
            continue;
        const prior = entries.get(rel);
        entries.set(rel, {
            gitlink: gitlink || prior?.gitlink === true,
            nested: nested || prior?.nested === true,
        });
    }
    const out = new Set();
    const venvs = venvPrefixes([...entries.keys()], includes);
    for (const [rel, entry] of entries) {
        if (insideAny(rel, venvs))
            continue;
        const abs = resolve(root, rel);
        // Filter against the original superproject path. Otherwise a submodule
        // mounted at vendor/ or build/ would bypass the parent's skip policy when
        // recursion resets its relative root.
        if (skippedPath(relative(state.topRoot, abs), includes))
            continue;
        const followChild = (entry.gitlink && opts.followSubmodules === true) ||
            (entry.nested && opts.followNestedRepos === true);
        if (followChild) {
            // A deinitialized gitlink can resolve upward to the superproject when Git
            // runs inside it, and a nested-looking directory may have no repo at all.
            // Requiring the child's own .git prevents duplicate, mis-prefixed parent
            // files and recursive loops.
            if (!existsSync(join(abs, ".git")))
                continue;
            let childFiles = gitVisibleFiles(abs, includes, opts, state);
            if (childFiles === null) {
                // Do not let one broken child recreate a "healthy but incomplete"
                // graph. Match the top-level fail-soft contract locally: fall back to
                // the filesystem for this child only, preserving the parent repo's Git
                // visibility and every built-in skip/size guard. Child Git ignore rules
                // are unavailable in this exceptional path, just as they are when the
                // top-level Git command fails and walkDir uses its filesystem fallback.
                // Let an unreadable filesystem fallback surface rather than claiming a
                // healthy graph that silently omitted the child again.
                childFiles = walkFilesystem(abs, includes);
            }
            for (const file of childFiles)
                out.add(file);
            continue;
        }
        try {
            const stat = lstatSync(abs);
            if (!stat.isFile() || stat.size > fileLimit(abs))
                continue;
        }
        catch {
            // A tracked file deleted from the working tree is still printed by
            // `--cached`; absence means it is not part of the current source set.
            continue;
        }
        out.add(abs);
    }
    state.activeRoots.delete(rootKey);
    return [...out].sort();
}
/** The historical, non-recursive Git path. Kept separate so the default does
 * exactly the same command, filtering, ordering, and duplicate handling as it
 * did before submodule support existed. */
function gitVisibleFilesShallow(root, includes) {
    const result = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--"], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 64 * 1024 * 1024,
    });
    if (result.status !== 0 || result.error || typeof result.stdout !== "string")
        return null;
    const out = [];
    const rels = result.stdout.split("\0");
    const venvs = venvPrefixes(rels, includes);
    for (const rel of rels) {
        if (!rel || skippedPath(rel, includes) || insideAny(rel, venvs))
            continue;
        const abs = resolve(root, rel);
        try {
            const stat = lstatSync(abs);
            if (!stat.isFile() || stat.size > fileLimit(abs))
                continue;
        }
        catch {
            // A tracked file deleted from the working tree is still printed by
            // `--cached`; absence means it is not part of the current source set.
            continue;
        }
        out.push(abs);
    }
    return out;
}
/** A path (git-relative, either separator) is skipped when any of its
 * segments is a skippable directory name — the final segment doubles as the
 * dot-FILE check (`.eslintrc.js` and friends are not source either). */
function skippedPath(path, includes) {
    return path.replace(/\\/g, "/").split("/").some((segment) => shouldSkipDir(segment, includes));
}
/** Marker file every Python virtual environment carries at its root (PEP 405). */
export const VENV_MARKER = "pyvenv.cfg";
/**
 * Directories (relative, `/`-separated, trailing `/`) that hold a Python virtual
 * environment: the parent of every listed `pyvenv.cfg`. A venv is installed
 * packages, never hand-written source, but it is often neither named `venv` nor
 * gitignored (`qa-artifacts/release-py311/`), so the name-based SKIP_DIRS misses
 * it and Deep pays one LLM call per site-package file. `--include-dir <name>` of
 * the environment's directory name restores it, like any SKIP_DIRS entry.
 */
function venvPrefixes(rels, includes) {
    const out = [];
    for (const raw of rels) {
        const rel = raw.replace(/\\/g, "/");
        const slash = rel.lastIndexOf("/");
        if (slash <= 0 || rel.slice(slash + 1).toLowerCase() !== VENV_MARKER)
            continue;
        const dir = rel.slice(0, slash);
        if (includes?.has(dir.slice(dir.lastIndexOf("/") + 1)))
            continue;
        out.push(dir + "/");
    }
    return out;
}
function insideAny(rel, prefixes) {
    if (!prefixes.length)
        return false;
    const p = rel.replace(/\\/g, "/");
    return prefixes.some((d) => p.startsWith(d));
}
function walkFilesystem(dir, includes) {
    const out = [];
    const pending = [dir];
    while (pending.length) {
      const current = pending.pop();
      let entries;
      try { entries = readdirSync(current, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
            if (shouldSkipDir(entry.name, includes))
                continue;
            if (!includes?.has(entry.name) && existsSync(join(full, VENV_MARKER)))
                continue;
            pending.push(full);
        }
        else if (entry.isFile()) {
            if (entry.name.startsWith("."))
                continue; // dot-files are not source either
            try {
                if (statSync(full).size > fileLimit(full))
                    continue;
            }
            catch {
                continue;
            }
            out.push(full);
        }
      }
    }
    return out;
}
