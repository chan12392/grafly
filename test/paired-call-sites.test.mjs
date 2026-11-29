import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { executeCliRequest } from "../dist/search/cli-request.js";

const cli = resolve("dist/cli.js");

test("resident callers drops a stale quote and reads its new line after a rebuild", async t => {
    const cwd = mkdtempSync(join(tmpdir(), "grafly-resident-citation-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const source = "export function target() {}\nexport function caller() { target(); }\n";
    const file = join(cwd, "api.js");
    async function run(...argv) {
        const reply = await executeCliRequest({ command: argv[0], argv, cwd });
        assert.equal(reply.exitCode, 0, reply.stderr);
        return reply.stdout;
    }
    async function hit() {
        const { matches } = JSON.parse(await run("callers", "target", "--no-refresh", "--json"));
        return matches[0].hits.find(row => row.id === "api.js#caller");
    }
    writeFileSync(file, source);
    await run("build");
    assert.equal((await hit()).callSite.line, 2);
    writeFileSync(file, "\n" + source);
    assert.equal((await hit()).callSite, undefined);
    await run("build");
    assert.equal((await hit()).callSite.line, 3);
});

for (const target of ["left", "right"]) {
    test("callers cites the resolved invocation imported from " + target, () => {
        const dir = mkdtempSync(join(tmpdir(), "grafly-paired-"));
        function run(...args) {
            const result = spawnSync(process.execPath, [cli, ...args], {cwd: dir, encoding: "utf8", windowsHide: true});
            assert.equal(result.status, 0, result.stderr);
            return result.stdout;
        }
        for (const module of ["left", "right"])
            writeFileSync(join(dir, module + ".js"), "export function verify() {}\n");
        writeFileSync(join(dir, "ambiguous.js"), "export function uncertain() { verify(); }\n");
        const source = [
            "import {verify as check} from './" + target + ".js';",
            "export function caller() {",
            "  // verify() used to be called here",
            "  return check();",
            "}",
        ].join("\n");
        writeFileSync(join(dir, "client.js"), source);
        run("build");
        function lookup() {
            const {matches, ambiguousCalls} = JSON.parse(run("callers", "verify", "--json", "--no-refresh"));
            assert.ok(ambiguousCalls.some(site => site.source === "ambiguous.js#uncertain"));
            const selected = matches.find(m => m.symbol.path === target + ".js");
            assert.ok(matches.some(m => m !== selected && !m.hits.length));
            assert.equal(selected.hits.length, 1);
            return selected.hits[0];
        }
        assert.equal(lookup().name, "caller");
        assert.deepEqual(lookup().callSite, {line: 4, text: "return check();"});
        assert.match(run("callers", "verify", "--no-refresh"), /4: return check\(\);/);
        writeFileSync(join(dir, "client.js"), source.replace("return check();", "return 0;"));
        assert.equal(lookup().callSite, undefined);
    });
}
