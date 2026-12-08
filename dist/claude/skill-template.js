// The grafly Claude Code skill, bundled as a string so `grafly init` can write it into a
// consumer repo's .claude/skills/grafly/SKILL.md (no network fetch, version-locked to the
// installed grafly). This is the single source of truth for the skill text; grafly's own
// repo copy is regenerated from here when `init` runs in this repo. Mirrors the `.cjs`
// shim pattern in shim-template.ts.
export function skillTemplate() {
    return `---
name: grafly
description: Locate code, trace dependencies and scope edits in repositories indexed by grafly. Consult the graph before broad searches or source reads.
---

# Grafly

Choose the command that answers the question. Each result cites its source range.

| Need | Command |
| --- | --- |
| Locate code or explain a flow | \`grafly ask "<question>"\`. Add \`--source -n 1\` for one definition. Widen \`-n\` for collisions or multiple bodies, and use \`--full\` for a longer span. |
| Find every indexed occurrence | \`grafly grep "<pattern>"\`. Use \`--fixed\` for literals, \`-i\` to ignore case. If a signature misses, try the bare name. Check unreadable files and omitted hit counts. |
| Inspect a file's API | \`grafly skeleton <file>\` lists signatures and spans. |
| Find callers or assess an edit | \`grafly callers <sym>\`. Use \`--direction out\` for dependencies, \`--depth 2\` for nearby impact or \`--depth all\` for the connected closure before a refactor. Qualify ambiguous names. |
| Explore an unfamiliar project | \`grafly map\` shows directory hubs. Read the named cards. \`--max-dirs N\` widens the view. |

Scope a monorepo search with \`--in <path>/\`. Use the cited span directly. For a weak match, choose a different tool for the missing evidence. Search unindexed files with ordinary filesystem tools. Keep Grafly output intact so truncation notices and savings remain visible.

## Index and read-only work

Queries normally refresh the structural graph. \`.grafly/INDEX.md\` and the Markdown cards can lag behind edits. Use \`grafly check\` for CI and \`grafly build\` to create an index. Add \`--deep\` when a concept map is requested.

For an audit, add \`--read-only\` or set \`GRAFLY_READONLY=1\` to query the saved index without refresh or cache writes. \`--no-refresh\` still permits the ask answer cache.

## Savings

For a free-form reply, sum the reported token estimates once per call and include the dollar total when supplied. Example: \`🌱 grafly saved ~12,400 tokens this turn (3 calls)\`. Omit the tally for exact-output or structured replies.
`;
}
