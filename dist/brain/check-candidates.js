import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { walkDir } from '../ingest/fs.js';
import { relPosix } from '../util/paths.js';
import safePath from '../util/safe-path.cjs';
import { readSourceFile } from '../util/source.js';

// Require an observable literal. Words like "bounded", "near" and "opt-in" alone are too vague.
function checkLiterals(rule) {
    const env = rule.match(/\b(?:disabled|off)\s+(?:by default\s+)?(?:unless|without)\s+`?([\w]+_[\w]+)\b/i)
        ?? rule.match(/\b([\w]+_[\w]+)`?\s+(?:is |must be )?(?:disabled|off) by default\b/i);
    if (env && env[1] === env[1].toUpperCase()) return [env[1]];
    const off = rule.match(/\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+=(?:0|false))\b/);
    if (off && /\b(?:when|disabl\w*|turn off)\b/i.test(rule)) return [off[1]];
    const path = rule.match(/\b(?:never|do not|must not)\s+(?:read|write(?: to)?|edit|modify|create|add|delete|commit|track|include|import)\s+[`'"]?((?:[\w.-]+\/)+[\w.-]*|[\w-]*\.[\w-][\w.-]*)(?=[`'"\s,;]|$)/i);
    if (path) return [path[1].replace(/\.$/, '')];
    const bound = rule.match(/\b(?:cap|limit)\s+([^.,;]{1,80}?)\s+(?:at|to)\s+(\d+(?:\.\d+)?)(?:\s+(KiB|MiB|GiB|KB|MB|GB|bytes|seconds|ms))?\b/i);
    if (bound) return bound[3] ? [bound[2] + ' ' + bound[3]] : [bound[1], bound[2]];
    const constant = rule.match(/\b(MAX_[A-Z0-9_]+|[A-Z][A-Z0-9_]*_(?:LIMIT|CAP|MAX))\s*(?:=|must be|must equal)\s*(\d+(?:\.\d+)?)\b/);
    return constant ? [constant[1], constant[2]] : null;
}

export function checkCandidates(repo, rules) {
    const matches = [];
    for (const record of rules) {
        const rule = record?.rule;
        if (typeof rule !== 'string') continue;
        const literals = checkLiterals(rule);
        if (!literals) continue;
        const tokens = literals.map(value => new RegExp('(?<![\\w-]|\\d\\.)' + value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w-]|\\.[\\w-])'));
        matches.push({ rule, tokens, suggestedTest: 'test/', score: 0 });
    }
    const dir = join(repo, 'test');
    const files = matches.length && lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ? walkDir(dir).sort() : [];
    for (const file of files) {
        if (!/\.(?:[cm]?[jt]sx?|py|go)$/.test(file)) continue;
        let source;
        try { source = readSourceFile(safePath.assertNoSymlinks(file, repo)); }
        catch { continue; }
        for (const line of (source ?? '').split('\n')) {
            const title = line.match(/^\s*(?:test|it)\(\s*(['"`])(.*?)\1/);
            const assertion = /\b(?:assert[.(\s]|expect\()/.test(line) && !/^\s*(?:\/\/|#|\*)/.test(line);
            if (!title && !assertion) continue;
            for (const match of matches) {
                const inTitle = title && match.tokens.every(token => token.test(title[2]));
                const inAssertion = assertion && match.tokens.every(token => token.test(line));
                const score = inTitle ? 2 : Number(inAssertion);
                if (score <= match.score) continue;
                match.score = score;
                match.suggestedTest = relPosix(repo, file);
            }
        }
    }
    return matches.map(({ rule, suggestedTest }) => ({ rule, suggestedTest }));
}
