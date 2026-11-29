# Grafly — working agreements

## Repository status

- `chan12392/grafly` is the canonical repository. It is **not** a GitHub fork of
  `trailhq/Graft` and must stay that way.
- Never open pull requests against `trailhq/Graft` (or any `graft` remote), and
  do not add an `upstream` remote pointing at Graft. PRs go to `origin`
  (`chan12392/grafly`, default branch `master`) only.
- Divergence from Graft is intentional — same feature area, different
  direction. Do not port changes back, file issues upstream, or try to
  "re-sync" the codebase with Graft.
- The `graft` binary on PATH is a **grafly alias** (`bin` entry), not
  upstream Graft — it prints the same ⚖ circuit line. Do not treat its
  output as an upstream comparison. Real upstream Graft is not installed
  here; benchmarking against `@nanonets/graft` happens only on explicit
  request, via a temp install outside this repo.
- There is no update/sync channel to Graft by design: registry checks and
  `grafly upgrade` are disabled unless `GRAFLY_NPM_PACKAGE` is explicitly
  configured, and telemetry never runs without an explicit
  `GRAFLY_POSTHOG_KEY`. Do not re-enable either without an explicit request.
- `grafly brain` runs locally. `brain enable` preserves cached rules and enables
  a hidden worker during repository usage; `brain mine` runs it immediately and
  `brain disable` stops automatic mining. No Brain server/account/token is needed.
  A configured model performs mining; manual notes need none. The shared miner
  is `service/brain-mining.mjs`; legacy server/storage and their contract tests
  live separately in private `chan12392/grafly-brain`, not in this current tree.
- No server or LLM key is required for rules: `grafly brain note` records a
  rule directly (symbol anchored + fingerprinted from the graph, or
  `--repo-wide`); the first note mints a local brain. `grafly brain digest`
  prints the repo digest so an agent can mine it in-session and add the result
  via `note --file`. CLI notes stay local, including after a remote-cache migration.
- The telemetry host default (`events.nanonets.com`) is dormant — nothing is
  sent without an explicit `GRAFLY_POSTHOG_KEY`, and any real deployment
  should point `GRAFLY_POSTHOG_HOST` at our own ingest anyway.

## Codebase facts

- This is a dist-level codebase: `dist/*.js` is the product source. There is
  no `src/` and no build step — edit the JS directly. Maintain the shipped
  `*.d.ts` declarations alongside JS changes; `test/types-contract.test.mjs`
  checks value exports and literal constants. Obsolete source maps are excluded
  from Git and npm packages because their original TypeScript sources do not exist here.
  The empty `graph/types.js` runtime stub is also excluded; its schema declaration
  remains necessary for the public API.
- Internal identifiers may still carry `graft*` names (e.g. `graftCliPath`)
  from before the rename; they resolve to this package's own files.
- Local index lives in `.grafly/` (gitignored, regenerable). `dist/` is
  excluded by default SKIP_DIRS; this repo was indexed via
  `grafly build --include-dir dist` — the setting is persisted.

## Commands

- Test: `npm test` (runs `scripts/run-tests.mjs`). Requires Node >=22.12.0.
- Rebuild index: `grafly build` (add `--deep` for the LLM concept map).
- `--deep` without an API key uses the active Codex or Claude terminal CLI:
  Luna (low reasoning) or Haiku, with the CLI's own login. Outside an agent,
  `GRAFLY_AGENT_HOST=codex|claude` selects it explicitly. No implicit proxy probe.
  Explicit API configuration and an explicitly set `GRAFLY_AMBIENT_URL` remain
  supported. Vision and Brain mining retain their separate provider paths.
- Automatic Deep is opt-in via `~/.grafly/auto-deep.json`; `transport: "agent"`
  runs one CLI request at a time, carrying each queued caller's configuration
  directory. CLI failures preserve structural retrieval and never switch agents
  or upgrade to a larger model. See `docs/AUTO_DEEP.md`.

## vs upstream graft 0.18.0 (measured 2026-09-19, this machine)

Identical engine for build/grep/ask — same output bytes and same
token-savings estimate (e.g. ask: ~21.9k tok saved, 89%, both tools).
Differences measured:

- `callers` on a 600-same-name-match / 91,200-edge synthetic repo where
  every call is an aliased import (`import {work as wN}`): graft resolves
  **zero** call edges (all dropped as ambiguous — every match reports
  "no indexed callers") in 3.4s; grafly resolves all 90,000 of them
  through the import specifier in 0.95s and reports the abstain verdict.
  On small graphs (4k edges) grafly adds ~0.15s judge overhead instead.
- grafly-only: circuit verdict line, `--top N`, `--limit N` per-match hit
  cap (default 100, `0`/`all` = unlimited), `GRAFLY_CIRCUIT_LOG`,
  `ambiguousCalls` / `unresolvedNameRefs` undercount reporting,
  near-miss "did you mean" suggestions on unknown symbols,
  brain self-host/keyless paths, no telemetry spawn.
- Fixed since: `--top` no longer truncates when the circuit abstains
  (traverse-cli.js); ambiguous-name call sites dropped at resolve time are
  recorded in `graph.ambiguousCalls` and surfaced by `callers`; and bare
  calls to imported bindings resolve through the import specifier
  (extract.js stamps `specifier` + exported name, resolve.js resolves inside
  that file only) — `import {work as w5}` then `w5()` now produces a real
  `calls` edge, and repo-wide ambiguous names that are unique inside the
  imported module resolve correctly too.
- `dist/circuit/judge.js` ranks ambiguous symbols using graph and query evidence.
- Improvement backlog: (a) degreeMap/judge skip on small graphs lives in
  `dist/circuit/`; (b) adjacency
  disk-cache dropped — callers' dominant cost is the wiring.json parse,
  not the O(edges) adjacency pass; ~~(c)~~ DONE: generic-tier import-alias
  calls resolve — generic.js collects per-language bindings (rust use,
  solidity/dart/scala/clojure/elixir/lua) and stamps specifier+exported name;
  ~~(d)~~ DONE: `wiring-traverse.json` slim sidecar (id/name/kind/path/span/
  origin/chars + edges + ambiguousCalls) emitted by write.js, served via
  loadTraverseCached with stale/missing fallback to wiring.json — callers,
  grep and workspace federation use it (~27% of
  wiring bytes on this repo); (e) benchmark on a large real repo — the
  upstream "~12s" figure is from a 144k-edge graph on different hardware;
  (f) a `compact`/`pack` digest prototype and `session_compact` were removed.

## Tool output

- Grafly owns `dist/tool-output/` execution, raw-output archives and host delivery.
- `grafly run -- <executable> <args>` runs once and preserves the exit code.
  The CLI returns the original output. Recognized file reads support bounded
  or conditional reads. `grafly read <path>` reads files/directories in bounded ranges
  with path:line provenance — no command runs. Never truncate unknown output.
- `grafly output <id>` verifies and retrieves raw streams. Local output archives
  share a 20 MiB budget: oldest completed records expire first; active writers
  are protected even above the budget. Chat/session histories stay untouched.
- For omitted details, use `grafly output <id> --find '<literal>'` first;
  `--context 0` returns exact matching lines. Honor `complete`/`next_start` and
  use bounded line ranges when more context is needed. See the tool output doc
  for match/byte limits; avoid dumping whole archives to answer narrow questions.
- `grafly output-hook` installs SessionStart/UserPromptSubmit guidance in the
  active CODEX_HOME. It never grants PreToolUse permission or rewrites commands.
  Agent adherence is required; this is not automatic interception of all tools.
- Separately, `dist/tool-output/route-hook.js <codex|devin|hermes>` rewrites
  supported literal terminal commands through Grafly. Only those three hosts
  are allowed. Codex rewrites only in `dontAsk`/`bypassPermissions`; Devin and
  Hermes retain their normal approval flow. Native Read/Grep, complex shell,
  TTY and background calls pass through. Do not restore the old first-read gate.
- Focused checks: `node --test test/tool-output.test.mjs`; real Codex loopback
  acceptance additionally uses `GRAFLY_TEST_CODEX` and `test/tool-output-native.test.mjs`.
- Details and current limits: [tool output](docs/TOOL_OUTPUT.md).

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
