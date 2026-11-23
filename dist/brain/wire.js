/**
 * Writing a brain's rules into the instruction file each coding agent already
 * reads.
 *
 * Two delivery paths exist and both matter. Every `grafly ask` carries the rules
 * for the symbols in its answer — that is the precise one. This is the broad
 * one: the repo-wide conventions, sitting in `AGENTS.md` / `CLAUDE.md` /
 * `.cursor/rules` where the agent picks them up whether or not it ever calls
 * grafly.
 *
 * The rules land in their OWN fenced block (`BRAIN_MARKERS`), never inside the
 * instruction block: instructions are static and rewritten by `init`, rules
 * change whenever the brain does, and `uninstall` has to be able to remove
 * either one.
 */
import { join } from 'node:path';
import { HOSTS, detectHosts } from '../hosts/registry.js';
import { upsertSection, removeSection, BRAIN_MARKERS } from '../hosts/sections.js';
import { statSync } from 'node:fs';
import { normalizedRule, ruleKey } from './rules.js';
/** How many rules go into an instruction file. */
const MAX_FILE_RULES = 40;

// Cross-symbol paraphrases are a presentation decision only. Keep the original
// anchors for ask/status. Require a shared citation and two distinct phrases
// from it; a commit can establish several completely different rules.
function sharesPhrases(left, right) {
    // Similar subjects alone cannot distinguish, e.g., enabling from disabling
    // a cache. Limit paraphrase matching to equivalent leading actions.
    const action = text => text.toLowerCase().replace(/^never truncate\b/u, 'preserve')
        .replace(/^favor\b/u, 'rank').replace(/^run\b/u, 'apply').match(/^\p{L}+/u)?.[0];
    const verb = action(left);
    if (!verb || smallWords.has(verb) || verb !== action(right)) return false;
    const words = text => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const a = words(left), b = words(right);
    const pair = (list, i) => list[i] + ' ' + list[i + 1];
    const pairs = new Set(b.slice(1).map((_, i) => pair(b, i)));
    const matched = new Set();
    for (let i = 0; i + 1 < a.length; i++) {
        const x = a[i], y = a[i + 1];
        if (x.length < 3 || y.length < 3 || smallWords.has(x) || smallWords.has(y)) continue;
        if (!matched.has(x) && !matched.has(y) && pairs.has(pair(a, i))) {
            matched.add(x);
            matched.add(y);
        }
    }
    if (matched.size < 4) return false;
    // Small edits to literals, thresholds or a single qualifier can reverse a
    // decision. Only fold distinct phrasings, never those near-identical edits.
    const literals = text => (text.match(/`[^`]*`|"[^"]*"|\d+(?:\.\d+)*|[<>=!]=|\bdo not\b/gu) ?? []).join('\n');
    return literals(left) === literals(right) &&
        new Set(a.filter(word => !b.includes(word))).size >= 2 &&
        new Set(b.filter(word => !a.includes(word))).size >= 2;
}
const smallWords = new Set('if do never always the and for with from that this when then while into through only each over every than without'.split(' '));

function sectionRules(rules) {
    const unique = [], byCitation = new Map(), byKey = new Map();
    for (const rule of rules) {
        const key = ruleKey(rule);
        const citation = rule.sourceUrl || rule.source;
        const groupKey = JSON.stringify([citation, rule.symbol.includes('#')]);
        const group = byCitation.get(groupKey) ?? [];
        const previous = byKey.get(key) ?? (citation && group.find(r =>
            (!r.why || !rule.why || r.why === rule.why) &&
            (normalizedRule(r.rule) === normalizedRule(rule.rule) || sharesPhrases(r.rule, rule.rule))));
        if (previous) {
            if (!previous.why && rule.why) previous.why = rule.why;
            continue;
        }
        const entry = { ...rule };
        unique.push(entry);
        byKey.set(key, entry);
        if (citation) {
            group.push(entry);
            byCitation.set(groupKey, group);
        }
    }
    return unique;
}

function ruleLine(r) {
    const source = r.sourceUrl || r.source;
    return `- ${r.rule}${r.why ? ` Why: ${r.why}` : ''}${source ? ` (${source})` : ''}`;
}
/**
 * Render the rules block for an instruction file.
 *
 * Grouped by the file the rule governs, because that is how someone reads a
 * codebase, and repo-wide rules (no symbol) come first — they apply everywhere,
 * so they should not be buried under a path heading.
 */
export function renderBrainSection(rules, repoLabel) {
    rules = sectionRules(rules);
    const generalRules = rules.filter(r => !r.symbol.includes('#'));
    const symbolRules = rules.filter(r => r.symbol.includes('#'));
    const capped = [...generalRules, ...symbolRules].slice(0, MAX_FILE_RULES);
    const lines = [
        '## House rules for this codebase',
        '',
        `Mined from ${repoLabel}'s own history — commit messages and pull-request`,
        'discussion. These are decisions the team has already made, so',
        'follow them and do not re-litigate them in passing. Each is attributed to',
        'what established it.',
        '',
    ];
    const byFile = new Map();
    for (const r of capped) {
        // A node id is `<path>#<QualifiedName>`; everything before the '#' is the file.
        const file = r.symbol.includes('#') ? r.symbol.slice(0, r.symbol.indexOf('#')) : '';
        const bucket = byFile.get(file);
        if (bucket)
            bucket.push(r);
        else
            byFile.set(file, [r]);
    }
    const general = byFile.get('') ?? [];
    for (const r of general)
        lines.push(ruleLine(r));
    if (general.length)
        lines.push('');
    for (const [file, group] of [...byFile].filter(([f]) => f !== '').sort()) {
        lines.push(`### ${file}`);
        for (const r of group)
            lines.push(ruleLine(r));
        lines.push('');
    }
    const omittedGeneral = Math.max(0, generalRules.length - MAX_FILE_RULES);
    const omittedSymbols = rules.length - capped.length - omittedGeneral;
    if (omittedGeneral)
        lines.push(`_${omittedGeneral} repo-wide rule${omittedGeneral === 1 ? '' : 's'} omitted from this bounded section._`);
    if (omittedSymbols)
        lines.push(`_${omittedSymbols} more rules apply to specific symbols; grafly attaches those to each \`grafly ask\` answer._`);
    return lines.join('\n').trimEnd();
}
/** Build the probe `detectHosts` needs. Mirrors hosts/init.ts's own. */
function probeFor(repo, home) {
    return {
        home,
        repo,
        dirExists: (p) => {
            try {
                return statSync(p).isDirectory();
            }
            catch {
                return false;
            }
        },
    };
}
/**
 * Every instruction file a brain section should go in.
 *
 * `section`-kind hosts only. An `owned`-kind host (Cursor's `.mdc`, Kiro's
 * steering file, a `SKILL.md`) is a file grafly rewrites whole from a pure
 * template, so a second managed region inside one would be erased by the next
 * `init` — those agents get their rules through `grafly ask` instead, which they
 * all call.
 *
 * Deduplicated by path: three hosts target `AGENTS.md`, and writing it three
 * times in one pass is just three identical upserts.
 */
export function brainSectionTargets(repo, home, ids) {
    const selected = ids?.length
        ? HOSTS.filter((h) => ids.includes(h.id))
        : detectHosts(probeFor(repo, home));
    const seen = new Set();
    const out = [];
    for (const h of selected) {
        if (h.kind !== 'section')
            continue;
        if (seen.has(h.relPath))
            continue;
        seen.add(h.relPath);
        out.push(h);
    }
    return out;
}
/**
 * Write the brain's rules into each selected host's instruction file.
 *
 * Best-effort per file: one unwritable path must not stop the rest, since a
 * partially delivered rulebook is strictly better than none.
 */
export function writeBrainSections(repo, home, rules, repoLabel, ids) {
    // Retired rules must leave every previously written section, even when the
    // corresponding host is no longer installed or selected on this machine.
    const targets = rules.length ? ids : HOSTS.filter(h => h.kind === 'section').map(h => h.id);
    const body = rules.length ? renderBrainSection(rules, repoLabel) : '';
    const out = [];
    for (const host of brainSectionTargets(repo, home, targets)) {
        const path = join(repo, host.relPath);
        try {
            const { action } = rules.length ? upsertSection(path, body, BRAIN_MARKERS) : removeSection(path, BRAIN_MARKERS);
            if (rules.length || action !== 'unchanged')
                out.push({ id: host.id, path, action });
        }
        catch {
            // Unwritable file (read-only checkout, a directory in the way). Skipped
            // silently here; the caller reports what it did get.
        }
    }
    return out;
}
