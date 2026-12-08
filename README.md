<p align="center">
  <img src="docs/assets/readme/hero.svg" alt="Grafly — a local code context graph for terminal agents" width="100%">
</p>

<p align="center">
  <a href="https://github.com/chan12392/grafly/actions/workflows/ci.yml"><img src="https://github.com/chan12392/grafly/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22.12-339933?logo=node.js&logoColor=white" alt="Node.js >= 22.12">
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux-lightgrey" alt="Windows | Linux">
</p>

<p align="center">
  <b>English</b> · <a href="README.ko.md">한국어</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> •
  <a href="#why-grafly">Why Grafly</a> •
  <a href="#benchmarks">Benchmarks</a> •
  <a href="#commands">Commands</a> •
  <a href="#agent-integration">Agent integration</a> •
  <a href="docs/REFERENCE.md">Full reference</a>
</p>

---

**Grafly** indexes a repository into a local graph of symbols, calls, documents and PDFs,
then answers the questions coding agents keep asking — *where is this handled?*,
*who calls this?*, *what does this change break?* — with ranked `file:line` pointers
instead of whole files.

- **Local by default.** Indexing and retrieval need no server, account or API key.
- **Fewer tokens.** Agents read a ranked excerpt, not every file that matched a grep.
- **Exact structure.** `callers`, `blast` and `map` come from the call graph, not from a model.
- **Agent-ready.** Opt-in wiring for Claude Code, Codex, Cursor, Copilot, Windsurf, Kiro, Antigravity, Hermes and more.

## Quick start

Requires Node.js >= 22.12 and Git. Windows and Linux (Node 22/24) are tested in CI.

```sh
git clone https://github.com/chan12392/grafly.git
cd grafly
npm ci
npm link

cd /path/to/your/repository
grafly build                                   # index code, docs and PDFs into .grafly/
grafly ask "where is configuration loaded" --source
grafly callers loadConfig --depth all
```

Grafly is installed from source; there is no npm registry release yet.
Native grammars may need Python and a C/C++ toolchain when no prebuilt parser fits.

## Why Grafly

<p align="center">
  <img src="docs/assets/readme/how-it-works.svg" alt="How Grafly works: build a local graph, then answer ask, grep and callers queries for terminal agents" width="100%">
</p>

| You want to… | Without Grafly | With Grafly |
| --- | --- | --- |
| Find where something is handled | grep, then open files one by one | `grafly ask "…" --source` returns ranked symbols with `file:line` and excerpts |
| Know who calls a function | text search that misses aliased imports | `grafly callers fn --depth all` walks the resolved call graph |
| Review a change's impact | read the diff and guess | `grafly blast --format markdown` lists dependents of the touched lines |
| Orient in a new repo | skim the tree | `grafly map` gives clusters, hubs and hotspots within a token budget |

Same-name symbols are ranked by the query, path and working directory, and an
ambiguous match is reported as ambiguous instead of being guessed.

## Benchmarks

<p align="center">
  <img src="docs/assets/readme/callers-benchmark.svg" alt="callers benchmark on an aliased-import synthetic repository" width="100%">
</p>

<p align="center">
  <img src="docs/assets/readme/token-savings.svg" alt="Tokens read by an agent: raw files versus grafly ask" width="100%">
</p>

Every figure above comes from a recorded measurement; the method, environment and date
are in [docs/assets/readme/measurements.md](docs/assets/readme/measurements.md).

## Commands

| Command | What it does |
| --- | --- |
| `grafly build` | Build `.grafly/` from code, Markdown/text and PDF text. `--deep` adds an LLM concept map; `--vision` reads images. |
| `grafly ask <query>` | Ranked nodes with exact `file:line`; `--source` adds excerpts. |
| `grafly grep <pattern>` | Search indexed source, ranked by graph connectivity. |
| `grafly callers <symbol>` | Callers, or callees with `--direction out`; `--depth all` for the full radius. |
| `grafly blast` | Blast radius of a diff, with a Mermaid PR comment via `--format markdown`. |
| `grafly map` | Token-budgeted orientation: clusters, hubs and hotspots. |
| `grafly skeleton <file>` | Signatures-only view of a file. |
| `grafly check` | Exit non-zero when `.grafly/` is stale — for CI. |
| `grafly serve` / `daemon` | Keep the CLI and embedded XERJ search resident. |
| `grafly brain` | Record and mine repository rules locally. |
| `grafly run` / `output` | Run a command once and retrieve its verified raw output later. |

Run `grafly --help` for every command and option.

## Language support

Tree-sitter grammars: TypeScript/JavaScript, Python, Go, Java, Kotlin, PHP, R and Swift.
PowerShell is covered by the breadth extractor. When a native grammar cannot load,
Grafly reports it and falls back to WASM extraction.

## Agent integration

Installing Grafly changes no agent settings. Opt in explicitly:

```sh
grafly init --dry-run    # preview
grafly init              # wire detected agents
grafly hooks             # reconcile hooks with installed defaults
grafly doctor            # check CLI versions and installed wiring
grafly uninstall         # remove the integration
```

Existing hooks from other tools are preserved. Hermes automatic retrieval is described
in [docs/HERMES_HOOK.md](docs/HERMES_HOOK.md).

`grafly doctor [dir]` checks Claude, Codex, Devin and Antigravity (`agy`). It compares installed wiring with the installer and records observed CLI versions in the index's `.cache/doctor-hosts.json`. A later run prints version changes. Use `--read-only` to keep the previous baseline and `--json` for machine-readable findings. Wiring or probe failures set exit code 1.

### Grok Build / Cursor plugin

This repository is also a Grok Build (Cursor) plugin: `.cursor-plugin/plugin.json` ships the
grafly skill (`skills/grafly/SKILL.md`) and logo. Install the grafly CLI (Quick start), then
install the plugin from the marketplace, or test it locally by copying `.cursor-plugin/`,
`skills/` and `assets/` into `~/.cursor/plugins/local/grafly/` and reloading the window.

## Privacy

- Build, ask, grep and callers run on your machine.
- `--deep`, `--vision` and Brain mining use the model **you** configure and can send
  repository material to it.
- Telemetry is off unless `GRAFLY_POSTHOG_KEY` is set explicitly. See [TELEMETRY.md](TELEMETRY.md).

## Documentation

- [Full reference](docs/REFERENCE.md) — every command, the XERJ backend, Brain, hooks
- [Documentation index](docs/README.md) — guides and historical evaluations
- [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [History](docs/HISTORY.md)

## Acknowledgements

Grafly is an independent project built on the graph and query engine of
[Graft](https://github.com/trailhq/Trail-Code) 0.18.0, and embeds the
[XERJ](https://github.com/xerj-org/xerj) `xerj-fts` library. Third-party notices are in
[THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES/).

## License

[MIT](LICENSE)
