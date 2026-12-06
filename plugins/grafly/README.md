# grafly plugin

This plugin adds the **grafly** skill to your coding agent. Grafly indexes a repository into a local
graph of symbols, calls, documents and PDFs, and answers questions such as "where is this handled?",
"who calls this function?" and "what does this change break?" with ranked `file:line` pointers and
short excerpts, so the agent reads far fewer tokens than it would by opening whole files.

## What it runs

The skill tells the agent to run the local `grafly` command-line tool (`grafly ask`, `grafly grep`,
`grafly callers`, `grafly skeleton`, `grafly map`, `grafly build`). The plugin itself contains no
hooks, no MCP server and no scripts. Grafly writes its index to `.grafly/` inside the repository.
It sends nothing over the network and needs no account or API key; telemetry is off unless you set
`GRAFLY_POSTHOG_KEY` yourself.

## Requirements

Install the grafly CLI once (Node.js 22.12 or later, and Git):

```sh
git clone https://github.com/chan12392/grafly.git
cd grafly && npm ci && npm link
```

Then run `grafly build` at the root of the repository you work in.

Source, documentation and issues: https://github.com/chan12392/grafly (MIT license).
