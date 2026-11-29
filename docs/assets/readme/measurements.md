# README figure measurements

## Estimated tokens per query

On 2026-11-29, we ran the Grafly CLI from the checkout at `6695292e1abc387f44861c2d3b4a63089f92260c` on Windows 11 x64 (build 26300), with Node.js 22.23.2 and an AMD Ryzen 7 5800X. These four source-scoped queries cover alias resolution, cache invalidation, rule mining and the test runner.

| Query | Scope | Counted source files | Full files | Returned context | Tokens saved | Reduction |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| How are import aliases resolved? | test | 3 | 2,334 | 297 | 2,037 | 87% |
| When are cached answers invalidated? | test | 3 | 7,183 | 309 | 6,874 | 96% |
| How does Brain mine rules? | service | 1 | 1,479 | 501 | 978 | 66% |
| How are tests run? | scripts | 3 | 5,438 | 320 | 5,118 | 94% |

Run these commands in PowerShell at the repository root with a local index in place.

```powershell
$env:GRAFLY_NO_DAEMON = '1'
node dist/entry.js ask "How are import aliases resolved?" --source -n 3 --in test --no-xerj --read-only
node dist/entry.js ask "When are cached answers invalidated?" --source -n 3 --in test --no-xerj --read-only
node dist/entry.js ask "How does Brain mine rules?" --source -n 3 --in service --no-xerj --read-only
node dist/entry.js ask "How are tests run?" --source -n 3 --in scripts --no-xerj --read-only
```

Each row transcribes the CLI’s token estimate. The baseline sums the indexed lengths of the **distinct source files covered by the hits** that have a stored size. The comparison counts the **rendered context body**, including returned excerpts. Both estimates round characters divided by four. The CLI adds its savings line and any follow-up hint after measuring the body. Document hits can appear in the context even when the index has no source-file size for them. These figures describe the initial retrieval, before any follow-up file reads. [Hit selection and context formatting](../../../dist/ask/ask.js) · [Baseline calculation](../../../dist/context/savings.js)

The run used the checkout’s existing graph and built-in lexical retrieval. The graph contained 354 nodes and 1,111 edges, with source files under `test`, `scripts`, `service` and `native`. The SHA-256 of `.grafly/.graph/wiring.json` was `7e73fc783a30d8b8de8716f9242a00c53c9255fab84c7de35115d44904e60c3f`. A different index, result limit or query scope can produce different hits and counts.

## Callers on aliased imports

The project’s 2026-09-19 record describes a synthetic repository with **600 same-name matches and 91,200 total graph edges**. All 90,000 call edges came from renamed imports such as `import {work as w5}`. The values below come from the run on the maintainer’s machine. The record gives no OS build, runtime version, fixture generator or timing protocol for that run. [Original benchmark in AGENTS.md](../../../AGENTS.md#vs-upstream-graft-0180-measured-2026-09-19-this-machine)

| Tool | Resolved call edges | Callers time |
| --- | ---: | ---: |
| Grafly | 90,000 | 0.95 s |
| Graft 0.18.0 | 0 | 3.4 s |

## Architecture diagram

`grafly build` extracts symbols, call edges and document material, including PDF text. Embedded XERJ supplies full-text candidates to `ask`. The `grep` command searches indexed source, and `callers` traverses graph edges. Agents opt into hooks to receive context in their terminals. [Build](../../../dist/graph/build.js) · [Document and PDF extraction](../../MATERIALS.md) · [Ask](../../../dist/ask/ask.js) · [Grep](../../../dist/search/grep.js) · [Traversal](../../../dist/graph/traverse-cli.js)
