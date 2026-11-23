/** Match prose formatting, but keep operators, numbers and quoted literals intact. */
export function normalizedRule(text) {
    return text.trim().replace(/\.$/u, '').split(/(`[^`]*`|"[^"]*"|'[^']*'|\b[A-Z][A-Z0-9_]+\b)/u)
        .map((part, i) => i % 2 ? part : part.replace(/\s+/gu, ' ').toLowerCase()).join('');
}

/** Local-only digests can cite a commit without a repository URL. */
export function ruleKey(rule) {
    return JSON.stringify([rule.symbol, rule.sourceUrl || rule.source || '', normalizedRule(rule.rule)]);
}

export function reasonField(why) {
    const reason = typeof why === 'string' && why.trim().replace(/\s+/gu, ' ');
    return reason ? { why: reason } : {};
}
