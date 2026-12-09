import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { join, basename, isAbsolute, resolve } from 'node:path';
import { homedir } from 'node:os';
import { readWiring } from './stats.js';
import { formatBlastRadius, incomingEdges, relevantRetrieval, formatOrientation } from './format.js';
import { patchStats, readStats, acquireLock, readSession, writeSession, resolveContextDir } from './state.js';
import { graftCliPath, claudeScriptPath } from './paths.js';
import { hasSavingsTally, stopTurn } from './tally.js';
import { scopeOf, scopesOfGraph } from '../graph/scopes.js';
import { hasGraflyIndex } from '../graph/root.js';
import { classifyToolUse, parseSavings, recordToolUse } from './session-metrics.js';
import { definitionFileSymbol } from '../ask/exact-symbol.js';
import { hasCodeTerms, proseRetrievalConfident, shouldRetrievePrompt } from './prompt-gate.js';
import { readStdinText } from '../util/stdin.js';
import startup from './startup.cjs';
function readStdin() {
    const seam = process.env.GRAFLY_TEST_STDIN ?? process.env.GRAFT_TEST_STDIN;
    const raw = seam !== undefined ? seam : safeReadFd0();
    try {
        return JSON.parse(raw);
    }
    catch {
        return {};
    }
}
function safeReadFd0() { try {
    return readStdinText();
}
catch {
    return '';
} }
function projectDir(input) {
    return process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
}
export function underGraft(dir, file) {
    const rel = file.startsWith(dir) ? file.slice(dir.length) : file;
    const normalized = rel.replace(/^[/\\]+/, '').replace(/\\/g, '/');
    return normalized.startsWith('.grafly/') || normalized.startsWith('grafly/') || normalized.startsWith('graft/');
}
/** Default budget for a graft child process invoked from a hook, matching the 8s
 * the installed hook entries carry. */
const CHILD_TIMEOUT_MS = 8000;
/** Headroom left for the hook's own work (read stdin, score, write session, emit)
 * after its `graft ask` child returns. */
const HOOK_OVERHEAD_MS = 2000;
/** Preferred minimum, capped below the actual hook budget even for tiny values. */
const MIN_CHILD_TIMEOUT_MS = 4000;
/**
 * How long the prompt hook may let `graft ask` run — derived from the budget that is
 * *actually installed* in this repo's `.claude/settings.json`, not from what the
 * current version of `settings-merge.ts` would install.
 *
 * Claude settings use seconds. Legacy millisecond-shaped values are interpreted
 * conservatively, and the tightest matching hook budget leaves headroom for emit.
 */
export function promptAskTimeout(dir) {
    return childTimeoutFor(installedHookTimeout(dir, 'UserPromptSubmit', 'prompt'));
}
export function postEditCheckTimeout(dir) {
    return childTimeoutFor(installedHookTimeout(dir, 'PostToolUse', 'post-edit'));
}
function childTimeoutFor(installed) {
    if (installed === null)
        return CHILD_TIMEOUT_MS - HOOK_OVERHEAD_MS;
    return Math.max(1, Math.min(Math.max(MIN_CHILD_TIMEOUT_MS, installed - HOOK_OVERHEAD_MS), installed - 500));
}
/**
 * Every settings file Claude Code merges hook definitions from, for a session
 * rooted at `dir`. The per-repo file is not the only place graft's hooks can be
 * installed: declaring them once at the user level wires every repo on the
 * machine at once, and such a repo has no `.claude/settings.json` at all.
 */
function hookSettingsFiles(dir) {
    const user = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
    return [
        join(dir, '.claude', 'settings.json'),
        join(dir, '.claude', 'settings.local.json'),
        join(user, 'settings.json'),
    ];
}
/** The timeout on one settings file's graft hook entry for `event`, or null if it
 * can't be read (no settings file, hand-edited shape, unparseable JSON). */
function hookTimeoutIn(file, event, subcommand) {
    try {
        const settings = JSON.parse(readFileSync(file, 'utf8'));
        const blocks = settings?.hooks?.[event];
        if (!Array.isArray(blocks))
            return null;
        let smallest = null;
        for (const block of blocks) {
            for (const h of block?.hooks ?? []) {
                if (typeof h?.command === 'string' && /(?:grafly|graft)-hooks\.cjs/.test(h.command) &&
                    h.command.trim().split(/\s+/).includes(subcommand) && Number.isFinite(h.timeout) && h.timeout > 0) {
                    // shortcut: values over 600 are legacy milliseconds; revisit for hooks needing over ten minutes.
                    const ms = h.timeout > 600 ? h.timeout : h.timeout * 1000;
                    smallest = smallest === null ? ms : Math.min(smallest, ms);
                }
            }
        }
        return smallest;
    }
    catch {
        return null;
    }
}
/**
 * The budget this hook is actually running under, or null when no settings file
 * declares one.
 *
 * The smallest declared timeout wins rather than the nearest, because when more
 * than one file declares the hook Claude Code runs every matching entry and this
 * process cannot tell which one launched it. Guessing high is the expensive
 * mistake: an overrunning child gets the whole hook SIGKILLed, so `emit()` and
 * `writeSession()` never run and the turn silently gets no retrieval at all.
 * Guessing low only shortens one query.
 */
function installedHookTimeout(dir, event, subcommand) {
    let smallest = null;
    for (const file of hookSettingsFiles(dir)) {
        const timeout = hookTimeoutIn(file, event, subcommand);
        if (timeout === null)
            continue;
        if (smallest === null || timeout < smallest)
            smallest = timeout;
    }
    return smallest;
}
/**
 * Append `--dir <contextDir>` for the hooks' own `graft ask`/`graft check`
 * children — the one place in this file that spawns the CLI itself rather
 * than reading `graft/` off disk (which already resolves through
 * `resolveContextDir` inside `util/state.ts` and `claude/stats.ts`). A no-op
 * when `GRAFT_DIR` isn't set, so an unconfigured repo's spawned CLI sees
 * byte-identical argv to before this existed.
 */
function withContextDirArg(dir, args) {
    return (process.env.GRAFLY_DIR ?? process.env.GRAFT_DIR) ? [...args, '--dir', resolveContextDir(dir)] : args;
}
function graftJson(dir, args, timeout = CHILD_TIMEOUT_MS) {
    try {
        // GRAFT_TEST_CLI is a test seam (mirrors GRAFT_TEST_STDIN/GRAFT_TEST_SYNC_RUN) so
        // tests can point the prompt hook's `graft ask`/`graft check` calls at a stub
        // script and observe the exact args it was invoked with, instead of shelling
        // out to the real CLI (which isn't built relative to the TS source under test).
        const cliPath = process.env.GRAFLY_TEST_CLI ?? process.env.GRAFT_TEST_CLI ?? graftCliPath();
        const out = execFileSync(process.execPath, [cliPath, ...args], { cwd: dir, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
        return JSON.parse(out);
    }
    catch (e) {
        // `graft check` exits non-zero when the graph is stale (by design) but still
        // prints valid JSON to stdout; recover it from the thrown error before giving up.
        if (e && typeof e.stdout === 'string' && e.stdout.trim()) {
            try {
                return JSON.parse(e.stdout);
            }
            catch { /* not JSON — fall through */ }
        }
        return null;
    }
}
async function promptAsk(dir, args) {
    const timeout = promptAskTimeout(dir);
    if ((process.env.GRAFLY_TEST_CLI ?? process.env.GRAFT_TEST_CLI) !== undefined)
        return graftJson(dir, args, timeout);
    const deadline = performance.now() + timeout;
    try {
        const { residentSearchResponse } = await import('../search/client.js');
        const response = await residentSearchResponse(args, { cwd: resolve(dir), deadline });
        if (response?.exitCode === 0)
            return JSON.parse(response.stdout);
    }
    catch { /* IPC or invalid JSON: let the CLI use the remaining budget. */ }
    const remaining = Math.floor(deadline - performance.now());
    return remaining > 0 ? graftJson(dir, args, remaining) : null;
}
/**
 * Source files that drifted since the last build, for the statusline's "N stale".
 * A stat probe against the build fingerprint (only suspect files are re-hashed)
 * replaces a `grafly check` child that re-extracted every file: 3s here and past
 * the hook budget on larger repos, on every edit. No fingerprint means unknown,
 * reported as 0 so the statusline shows a plain "stale".
 */
async function checkStaleCount(dir) {
    try {
        const { probeDrift, driftCount } = await import('../graph/fingerprint.js');
        const drift = probeDrift(dir, resolveContextDir(dir));
        return drift ? driftCount(drift) : 0;
    }
    catch {
        return 0;
    }
}
function emit(eventName, additionalContext) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: eventName, additionalContext } }));
}
/**
 * The absolute path of the file a PostToolUse edit touched, across host edit-tool
 * shapes:
 *   - Claude Code (`Write`/`Edit`/`MultiEdit`) states it directly as
 *     `tool_input.file_path` (already absolute).
 *   - Codex (`apply_patch`) carries the whole patch in `tool_input.command` and
 *     names the file in the patch header (`*** Add File:` / `*** Update File:`),
 *     as a repo-relative path — resolved against `dir` here. Take the first
 *     Add/Update target; that one file is enough to mark the graph dirty and
 *     draw a blast radius (the sync re-checks the whole tree anyway).
 * Returns null when neither shape yields a path, so the hook stays a clean no-op.
 */
export function editedFilePath(input, dir) {
    const direct = input?.tool_input?.file_path;
    if (typeof direct === 'string' && direct.trim())
        return direct;
    const cmd = input?.tool_input?.command;
    if (typeof cmd === 'string' && cmd) {
        const m = /^\*\*\*\s+(?:Add|Update)\s+File:\s+(.+?)\s*$/m.exec(cmd);
        if (m)
            return isAbsolute(m[1]) ? m[1] : join(dir, m[1]);
    }
    return null;
}
/** A file's blast radius is shown at most once per session: repeating it on
 * every edit only grows the turn. Remembered per file with a fingerprint of the
 * file's dependents, so it shows again only when who depends on the file
 * changes. Forgotten when the host compacts or clears the conversation.
 *
 * The earlier dedupe keyed on a digest of the rendered text, per subagent, for
 * 15 minutes. Measured on a long session, nearly every repeat came from those
 * keys: each subagent started with an empty memory, any re-rendered line
 * (a graph refresh, the 8-line cap) made a new digest, and the window expired. */
const BLAST_SHOWN_CAP = 128;
export function blastIsNew(dir, sessionId, file, dependents) {
    if (!sessionId)
        return true;
    const s = readSession(dir, sessionId);
    if (s.blastShown?.[file] === dependents)
        return false;
    // Entries written by the digest/timestamp scheme carry numbers; drop them.
    const shown = Object.entries(s.blastShown ?? {}).filter(([f, d]) => f !== file && typeof d === 'string');
    s.blastShown = Object.fromEntries([...shown, [file, dependents]].slice(-BLAST_SHOWN_CAP));
    writeSession(dir, sessionId, s);
    return true;
}
/** The blast-radius memory key for one edited file: its graph path (so the same
 * file edited through a worktree checkout is one key) and a fingerprint of its
 * dependents, order-free. */
export function blastKey(w, file) {
    const fp = file.replace(/\\/g, '/');
    const node = (w.nodes ?? []).find((n) => n.kind === 'file' && n.path && (fp === n.path || fp.endsWith(`/${n.path}`)));
    const deps = [...new Set(incomingEdges(w, file).map((e) => `${e.relation}<${e.source}`))].sort().join('\n');
    return { file: node?.path ?? fp, dependents: createHash('sha256').update(deps).digest('hex').slice(0, 16) };
}
/** One model session: a Claude session or Codex thread. A subagent's tool calls
 * arrive under its parent's session ID and share its blast-radius memory. */
export function contextKey(input) {
    return input?.session_id || input?.thread_id || process.env.CODEX_THREAD_ID || undefined;
}
export function forgetShown(dir, sessionId) {
    if (!sessionId)
        return;
    const s = readSession(dir, sessionId);
    // Compaction drops earlier injections from the context, so neither an old
    // blast radius nor an old retrieval pointer may keep a new one out.
    if (s.blastShown || s.injectedPointers?.length)
        writeSession(dir, sessionId, { ...s, blastShown: {}, injectedPointers: [] });
}
async function handlePostEdit(input, dir) {
    const file = editedFilePath(input, dir);
    if (!file || underGraft(dir, file))
        return;
    patchStats(dir, { dirty: true, staleCount: await checkStaleCount(dir), lastFile: basename(file) });
    const w = readWiring(dir);
    if (w) {
        const br = formatBlastRadius(w, file);
        if (br) {
            const key = blastKey(w, file);
            if (blastIsNew(dir, contextKey(input), key.file, key.dependents))
                emit('PostToolUse', br);
        }
    }
}
/**
 * The "you're working in backend/, weight it" hint: on a multi-scope repo,
 * narrow the prompt hook's `ask` call to whatever scope the last-edited file
 * (`stats.lastFile`, captured at {@link handlePostEdit}) sits in.
 *
 * `lastFile` is only a basename (not a repo-relative path — see
 * `handlePostEdit`), so this is a best-effort lookup against the CURRENT
 * graph: any file node whose path ends in `/<lastFile>` (or equals it, for a
 * repo-root file). Fails soft in every direction a hook must never crash on —
 * no graph, a single-scope graph, a lastFile no longer in the graph (moved,
 * deleted, or edited before the first build), or a basename that lands in
 * more than one scope (ambiguous: could be either sub-project) all skip the
 * hint silently, logging one line to stderr so the miss is visible without
 * ever failing the hook.
 */
export function lastFileScopeHint(dir, lastFile) {
    if (!lastFile)
        return null;
    try {
        const w = readWiring(dir);
        if (!w)
            return null;
        const scopes = scopesOfGraph(w);
        if (scopes.length <= 1)
            return null; // single-scope: no hint, no --in
        const matches = (w.nodes ?? []).filter((n) => n.kind === 'file' && (n.path === lastFile || n.path.endsWith(`/${lastFile}`)));
        if (matches.length === 0) {
            console.error(`[grafly] prompt hook: lastFile "${lastFile}" not found in the graph — skipping scope hint`);
            return null;
        }
        const prefixes = new Set(matches.map((n) => scopeOf(n.path, scopes).prefix));
        if (prefixes.size > 1) {
            console.error(`[grafly] prompt hook: lastFile "${lastFile}" matches more than one scope — skipping scope hint`);
            return null;
        }
        const [prefix] = prefixes;
        return prefix === '' ? null : prefix; // root scope: nothing to narrow
    }
    catch (e) {
        console.error(`[grafly] prompt hook: scope hint lookup failed (${e?.message ?? e}) — skipping`);
        return null;
    }
}
/**
 * PostToolUse on a retrieval tool. Two jobs, both a pure parse of the payload the
 * hook already received (no re-run):
 *
 *   1. Score the usage mix: classify the tool as a graft retrieval or a source
 *      read (Read/Grep/Glob) and bump the session's `graftReads`/`sourceReads`.
 *      Until this ran, those counters were never incremented, so
 *      `session_summary` telemetry shipped 0/0 for every session.
 *   2. Sum any `[grafly] tokens saved ≈ N` footers in the output into the running
 *      `savedTokens` total, so the statusline's `~N tok saved` reflects the
 *      session.
 *
 * A `[grafly]` footer is itself proof graft ran, so it also counts as a graft
 * read even when the tool name alone (a bare `Bash`) couldn't say so. A graft use
 * also flags the turn (`turnUsedGraft`) so the Stop hook's tally can resolve
 * whether the reply told the user what it saved. Stays a no-op on the
 * Write/Edit/unrelated-Bash majority: nothing to classify and no footer means
 * nothing is written.
 */
function handleToolUse(input, dir) {
    recordToolUse(dir, input?.session_id || 'default', { ...classifyAndScore(input?.tool_name, input?.tool_input?.command, () => input?.tool_response ?? input), host: 'claude-code' });
}
/**
 * Classify a tool use and, only when it could carry a graft footer, parse the
 * savings out of its (lazily-serialised) output.
 *
 * Source reads (Read/Grep/Glob) never print a `[grafly]` footer, and their output
 * is a whole file or every match — serialising and regexing that on every read
 * is the expensive, pointless case the widened PostToolUse matcher would
 * otherwise hit. So skip `payload()` entirely for them. For anything else, a
 * footer is itself proof graft ran (a bare `Bash graft …` the name couldn't
 * classify), so its presence upgrades the kind to 'graft'.
 */
function classifyAndScore(toolName, command, payload) {
    let kind = classifyToolUse(toolName, command);
    if (kind === 'source')
        return { kind, savedTokens: 0 };
    const savedTokens = parseSavings(JSON.stringify(payload() ?? ''));
    if (savedTokens > 0)
        kind = 'graft';
    return { kind, savedTokens };
}
/**
 * Cursor `postToolUse` (https://cursor.com/docs/hooks). Same job as
 * {@link handleToolUse} but over Cursor's payload shape: `tool_output` holds the
 * JSON-stringified result (a Shell `graft …` call's footer lives in its stdout),
 * and the session key is `conversation_id`.
 */
function handleCursorPostTool(input, dir) {
    const toolName = String(input?.tool_name ?? '');
    const command = input?.tool_input?.command ?? input?.tool_input?.cmd;
    recordToolUse(dir, cursorSessionId(input), { ...classifyAndScore(toolName, command, () => input?.tool_output ?? input?.tool_response ?? input), host: 'cursor' });
}
/** Cursor keys a chat by `conversation_id` (its `session_id` equivalent). */
function cursorSessionId(input) {
    return input?.conversation_id || input?.session_id || 'default';
}
/**
 * At turn end: what did this turn's input tokens actually cost?
 *
 * Deliberately ungated, unlike {@link countTallyTurn}: the blended rate has to
 * describe the session, and graft turns are not a fair sample of it — they are
 * the long, tool-heavy, cache-warm ones. Sampling only those would report a
 * cheaper token than the session really pays.
 *
 * Accumulates the pair, never the ratio, so the rate re-blends every turn. A
 * turn already billed (a duplicate Stop, or a Stop racing the transcript write)
 * is skipped on its uuid.
 */
function recordStopMetrics(input, dir) {
    try {
        const id = input?.session_id || 'default';
        const s = readSession(dir, id);
        const { billing, turn } = stopTurn(input?.transcript_path, s.turnUsedGraft);
        const newBilling = billing && billing.uuid !== s.lastBillingUuid;
        if (!newBilling && !s.turnUsedGraft) return;
        if (newBilling) {
            s.inputCostMicros = (s.inputCostMicros ?? 0) + billing.costMicros;
            s.inputTokensBilled = (s.inputTokensBilled ?? 0) + billing.tokens;
            s.lastBillingUuid = billing.uuid;
        }
        if (s.turnUsedGraft) countTallyTurn(s, turn);
        writeSession(dir, id, s);
    }
    catch {
        // A billing estimate is never worth failing the graph sync over.
    }
}
/**
 * At turn end: did the reply the user just read say what graft saved?
 *
 * Runs only on turns the tool-savings hook flagged, so a conversational turn
 * costs nothing. A turn we cannot observe — a host whose Stop hook names no
 * transcript, an unreadable file, or a Stop that fires before the final prose
 * is on disk — is counted in NEITHER total: the ratio these two numbers form
 * has to mean "of the turns we could check", not "of the turns we tried to".
 */
function countTallyTurn(s, turn) {
    s.turnUsedGraft = false;
    if (!turn || turn.uuid === s.lastTallyUuid) return;
    s.graftTurns = (s.graftTurns ?? 0) + 1;
    if (hasSavingsTally(turn.text)) s.reportedTurns = (s.reportedTurns ?? 0) + 1;
    s.lastTallyUuid = turn.uuid;
}
function handleStop(input, dir) {
    recordStopMetrics(input, dir);
    // sync-run.js ships next to this module inside the package, so it resolves in
    // any repo that installs graft (not just graft's own). Defensive existsSync:
    // if the package is somehow incomplete, skip rather than wedge on syncing:true.
    // GRAFT_TEST_SYNC_RUN is a test seam (mirrors GRAFT_TEST_STDIN) so tests can point
    // this at a stub file inside their own sandbox instead of writing into src/claude/.
    const syncRun = process.env.GRAFLY_TEST_SYNC_RUN ?? process.env.GRAFT_TEST_SYNC_RUN ?? claudeScriptPath('sync-run.js');
    if (!existsSync(syncRun))
        return;
    const stats = readStats(dir);
    if (stats?.dirty && acquireLock(dir)) {
        patchStats(dir, { syncing: true });
        const child = spawn(process.execPath, [syncRun, dir], { detached: true, stdio: 'ignore', windowsHide: true });
        child.unref();
    }
}
// Prompts that forbid changes ("파일은 수정하지 마세요", "read-only", "don't modify").
const NO_CHANGE_REQUEST = /수정\s*(?:하지|없이|금지)|변경\s*(?:하지|없이|금지)|읽기\s*전용|\bread[- ]only\b|\bdo(?:n't| not) (?:modify|change|edit|write)\b/i;
const READ_ONLY_HINT = '[grafly] no-change request: add --read-only to grafly commands (or set GRAFLY_READONLY=1); otherwise ask writes its .grafly answer cache.';
export async function main(event, { autoDeepScheduled = false } = {}) {
    const input = readStdin();
    const dir = projectDir(input);
    if (event === 'session-start') {
        if (input.source === 'compact' || input.source === 'clear')
            for (const key of new Set([contextKey(input), input.session_id || 'default']))
                forgetShown(dir, key);
        if (!autoDeepScheduled) {
            const { scheduleAutoDeep } = await import('../hosts/auto-deep.js');
            scheduleAutoDeep(dir, { agent: 'claude', sessionId: input.session_id || input.thread_id || process.env.CODEX_THREAD_ID, force: true });
        }
        // Before anything is emitted: refresh this repo's wiring if it was written by
        // an older graft, and pick up any cached "newer version on npm" answer.
        // background:false — a hook must never touch the network; the CLI
        // fills that cache, this only reads it.
        // Session start is the only event that needs upkeep and freshness; loading them here keeps
        // the per-tool-call events (tool-savings, post-edit) from paying for their imports.
        const { runUpkeep } = await import('../upkeep-run.js');
        const upkeep = runUpkeep(dir, undefined, { background: false }).lines;
        // Roll up any session that ended since we were last here. Queue-only — the
        // hook still touches no network; the CLI sends it later.
        const { flushClosedSessions } = await import('../telemetry/sessions.js');
        flushClosedSessions(dir);
        // INDEX.md's presence is the "indexed here" signal; its content no
        // longer ships — the orientation is one stable line (format.js), so a
        // rebuilt map can't churn the session's cache prefix. An unindexed
        // folder still gets any upkeep nudge on its own.
        const contextDir = resolveContextDir(dir);
        if (existsSync(join(contextDir, 'INDEX.md'))) {
            const { indexFreshness, staleBanner } = await import('../context/check.js');
            const orientation = formatOrientation(staleBanner(indexFreshness(dir, { contextDir })) ?? undefined);
            const context = upkeep.length ? `${upkeep.join('\n')}\n\n${orientation}` : orientation;
            if (startup.claimStartup(contextDir, input, context)) emit('SessionStart', context);
        }
        else if (upkeep.length) {
            emit('SessionStart', upkeep.join('\n'));
        }
        return;
    }
    if (event === 'post-edit') {
        await handlePostEdit(input, dir);
        return;
    }
    if (event === 'tool-savings') {
        // The user-level install fires on every Read/Grep in every folder; only
        // an indexed repo has session stats to record into.
        if (hasGraflyIndex(dir))
            handleToolUse(input, dir);
        return;
    }
    if (event === 'cursor-post-tool') {
        handleCursorPostTool(input, dir);
        return;
    }
    // Cursor closes a chat: force-close THIS conversation into a bucketed
    // `session_summary` now (its file's mtime is fresh, so the idle sweep would
    // skip it). Attributed to Cursor. The idle sweep stays on Claude's
    // session-start, whose Stop fires per turn and so has no real end signal.
    if (event === 'cursor-session-end') {
        const { summarizeSession } = await import('../telemetry/sessions.js');
        summarizeSession(dir, cursorSessionId(input), { host: 'cursor' });
        return;
    }
    if (event === 'stop') {
        handleStop(input, dir);
        return;
    }
    if (event === 'post-edit-sync') {
        await handlePostEdit(input, dir);
        handleStop(input, dir);
        return;
    }
    if (event === 'prompt') {
        const prompt = String(input?.prompt ?? '').trim();
        if (!shouldRetrievePrompt(prompt))
            return;
        // Pointers-only, small, gated. No --source: per-prompt injected tokens are
        // fresh full-price input on every turn (unlike the cached SessionStart
        // orientation), so the pack carries locators, never inlined code — the agent
        // pulls spans itself via `graft ask --source` when a pointer looks right.
        // relevantRetrieval then drops the pack entirely when the prompt barely
        // overlaps the top hit or when every hit was already injected this session.
        const askArgs = withContextDirArg(dir, ['ask', prompt, '.', '--json', '-n', '3']);
        // A request that forbids changes also forbids grafly's own writes: classify it before
        // searching so the ask runs read-only (no refresh, sync or answer cache) and the session
        // state is left alone. The hint tells the agent how to keep its own calls read-only too.
        const noChange = NO_CHANGE_REQUEST.test(prompt);
        const readOnly = noChange || process.env.GRAFLY_READONLY === '1';
        if (readOnly)
            askArgs.push('--read-only');
        const hint = noChange ? READ_ONLY_HINT : '';
        // "You're working in backend/, weight it": only fires on a multi-scope
        // repo whose lastFile resolves cleanly to one scope — see lastFileScopeHint.
        const scopeHint = definitionFileSymbol(prompt) ? null : lastFileScopeHint(dir, readStats(dir)?.lastFile);
        if (scopeHint)
            askArgs.push('--in', scopeHint);
        const ask = await promptAsk(dir, askArgs);
        if (!ask) {
            if (hint)
                emit('UserPromptSubmit', hint);
            return;
        }
        const id = input.session_id || 'default';
        const s = readSession(dir, id);
        s.lastQuery = prompt;
        const agent = input?.agent?.name;
        if (agent)
            s.perAgentQuery[agent] = prompt;
        // A prompt with code terms keeps the shared strength gate (and its nudge).
        // Prose injects only on confident evidence, otherwise nothing at all.
        const codeish = hasCodeTerms(prompt);
        const pack = codeish || proseRetrievalConfident(prompt, ask)
            ? relevantRetrieval(ask, s, 3, dir, !codeish) : null;
        const txt = [hint, pack].filter(Boolean).join('\n');
        if (txt)
            emit('UserPromptSubmit', txt);
        if (!readOnly)
            writeSession(dir, id, s);
    }
}
