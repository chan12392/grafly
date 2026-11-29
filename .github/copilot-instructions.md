<!-- grafly:brain:start -->
## House rules for this codebase

Mined from grafly's own history — commit messages and pull-request
discussion. These are decisions the team has already made, so
follow them and do not re-litigate them in passing. Each is attributed to
what established it.

### dist/ask/answer-cache.js
- Replay cached ask answers only when their covered files remain unchanged. (https://github.com/chan12392/grafly/commit/35871d0eab)

### dist/ask/ask.js
- Inline current source rather than stale crux excerpts in ask output. (https://github.com/chan12392/grafly/commit/b83903f170)

### dist/brain/local.js
- Preserve existing brain rules when re-mining. (https://github.com/chan12392/grafly/commit/300d1755d7)

### dist/claude/prompt-gate.js
- Skip recognizable conversation without filtering out short or mixed coding tasks. (https://github.com/chan12392/grafly/commit/381342f7e8)

### dist/graph/generic.js
- Resolve generic-tier import-alias calls using per-language bindings. (https://github.com/chan12392/grafly/commit/81edd86f18)

### dist/graph/lsp/client.js
- Hide optional language-server windows in resident builds. (https://github.com/chan12392/grafly/commit/5abe148626)

### dist/graph/resolve.js
- Surface unattributed edges rather than silently dropping them. (https://github.com/chan12392/grafly/commit/e75f3e0671)

### dist/graph/traverse-cli.js
- Preserve ambiguous symbol candidates across Grafly surfaces rather than silently discarding them. (https://github.com/chan12392/grafly/commit/dc49ba4279)
- Include reason codes in circuit verdicts so they can be audited by an LLM. (https://github.com/chan12392/grafly/commit/4f3aad935b)
- Keep the callers JSON envelope aligned with the mc.channel.v1 contract. (https://github.com/chan12392/grafly/commit/cf25d98d8e)

### dist/graph/workspace.js
- Preserve exact-symbol priority when combining workspace retrieval results. (https://github.com/chan12392/grafly/commit/8f0ad605b5)

### dist/hosts/auto-deep.js
- Do not let Windows background indexing delay first prompts. (https://github.com/chan12392/grafly/commit/2ed1f2a809)

### dist/hosts/codex-hooks.js
- Preserve shared hook paths when reinstalling Codex hooks. (https://github.com/chan12392/grafly/commit/e06d16b2ba)
- Express Codex hook installation timeouts in seconds. (https://github.com/chan12392/grafly/commit/0f618f6a1d)

### dist/tool-output/retention.js
- Cap raw-output archives at 20 MiB and protect active writers during pruning. (https://github.com/chan12392/grafly/commit/680e5434b6)

### dist/tool-output/runner.js
- Preserve failure output when applying tool-output compaction and budgets. (https://github.com/chan12392/grafly/commit/928d19ca4d)
- Honor GRAFLY_TOOL_OUTPUT=0 by disabling the tool-output runner entirely. (https://github.com/chan12392/grafly/commit/0c63692c48)
<!-- grafly:brain:end -->
