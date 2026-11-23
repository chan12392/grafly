import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { runCommand } from "../dist/tool-output/runner.js";
import { readPath, writeOutput } from "../dist/tool-output/output.js";
import { gateNativeRead } from "../dist/tool-output/conditional.js";
import { retrievalStats } from "../dist/tool-output/metrics.js";

function fixture(t) {
    const dir = mkdtempSync(join(tmpdir(), "grafly-cost-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const archiveDir = join(dir, "archive");
    const previous = process.env.GRAFLY_OUTPUT_DIR;
    process.env.GRAFLY_OUTPUT_DIR = archiveDir;
    t.after(() => {
        if (previous === undefined) delete process.env.GRAFLY_OUTPUT_DIR;
        else process.env.GRAFLY_OUTPUT_DIR = previous;
    });
    mkdirSync(join(dir, ".grafly", ".graph"), { recursive: true });
    writeFileSync(join(dir, ".grafly", ".graph", "wiring.json"), "{}");
    return { dir, archiveDir };
}

test("stats charge reduced archives once per delivered lookup, including search metadata and the reduction receipt", async t => {
    const { dir, archiveDir } = fixture(t);
    const cwd = join(dir, "child");
    mkdirSync(cwd);
    writeFileSync(join(cwd, "sample.cjs"), "console.log('본문 needle\\n'.repeat(512))");
    const chunks = [];
    const sink = { write: chunk => chunks.push(Buffer.from(chunk)) };
    const sinks = { stdout: sink, stderr: sink };
    const options = { ...sinks, archiveDir, cwd, env: { ...process.env, GRAFLY_TOOL_OUTPUT: "1" } };
    delete options.env.NODE_TEST_CONTEXT; // Allow the child to start its own TAP runner.
    const decision = { verdict: "reduced", streams: {
        stdout: { keep: [], output_bytes: 0 }, stderr: { keep: [], output_bytes: 0 },
    } };
    const run = await runCommand(process.execPath, ["--test", "sample.cjs"], { ...options,
        judge: () => ({ status: "ok", channel_id: "tool_output", decision }) });
    assert.equal(run.verdict, "reduced", run.reason);
    const saved = run.input_bytes - Buffer.concat(chunks).length;
    chunks.length = 0;
    for (const lookup of [{}, { stream: "stdout", start: 2, count: 2 }, { find: "needle", maxMatches: 1 }])
        writeOutput(run.id, { archiveDir, ...lookup }, sinks);
    const expected = { estimatedSavedTokens: Math.round(saved / 4), outputRequests: 3,
        outputBytes: Buffer.concat(chunks).length, freshReads: 0, freshBytes: 0, afterDenyRequests: 0 };
    writeFileSync(join(run.archive, "stderr.bin"), "broken");
    assert.throws(() => writeOutput(run.id, { archiveDir }, sinks), /integrity/);
    const raw = await runCommand(process.execPath, ["-e", "console.log(1)"], options);
    writeOutput(raw.id, { archiveDir }, sinks);
    assert.deepEqual(retrievalStats(dir), expected);
    assert.equal(retrievalStats(tmpdir()).outputRequests, 0);
    const cli = fileURLToPath(new URL("../dist/entry.js", import.meta.url));
    const stats = (...args) => execFileSync(process.execPath, [cli, "stats", ...args], { cwd, encoding: "utf8" });
    assert.deepEqual(JSON.parse(stats("--json")).toolOutput, expected);
    assert.match(stats(), /archive lookups: 3/);
    assert.doesNotMatch(readFileSync(join(archiveDir, "retrieval.jsonl"), "utf8"), /needle|sample\.cjs|grafly-cost-/);
    const manifestPath = join(run.archive, "manifest.json");
    const legacy = JSON.parse(readFileSync(manifestPath, "utf8"));
    delete legacy.retrieval_project;
    writeFileSync(manifestPath, JSON.stringify(legacy));
    writeOutput(run.id, { archiveDir, stream: "stdout", count: 1 }, sinks);
    assert.equal(retrievalStats(cwd).outputRequests, 1);
});

test("fresh reads require matching receipts and the first native or Grafly retry consumes a denial once", t => {
    const { dir, archiveDir } = fixture(t);
    const file = join(dir, "source");
    const text = "원본\n".repeat(150);
    writeFileSync(file, text);
    const a = { sessionId: "a" }, b = { sessionId: "b" };
    const full = readPath(file, { ...a, fresh: true });
    const reduced = readPath(file, a);
    assert.match(reduced, /unchanged/);
    const denied = gateNativeRead(file, a);
    assert.equal(denied.deny, true);
    assert.match(denied.reason, /--fresh --session-id=a$/);
    assert.equal(gateNativeRead(file, b).deny, false);
    const entry = fileURLToPath(new URL("../dist/tool-output/cli.js", import.meta.url));
    const range = execFileSync(process.execPath, [entry, "read", file, "--count", "2", "--fresh", "--session-id=a"]);
    assert.equal(gateNativeRead(file, a).deny, false);
    readPath(file, b);
    assert.equal(gateNativeRead(file, b).deny, true);
    assert.equal(gateNativeRead(file, { ...b, whole: false }).deny, false);
    assert.equal(gateNativeRead(file, b).deny, false);
    writeFileSync(file, "changed");
    readPath(file, { ...a, fresh: true });
    assert.deepEqual(retrievalStats(dir), { estimatedSavedTokens: Math.round((Buffer.byteLength(full) - Buffer.byteLength(reduced)) / 4),
        outputRequests: 0, outputBytes: 0, freshReads: 1, freshBytes: Buffer.byteLength(range), afterDenyRequests: 2 });
    // Keep the previous generation; once rotated twice, its older events expire.
    const path = join(archiveDir, "retrieval.jsonl");
    const pad = () => appendFileSync(path, " ".repeat(1536 * 1024) + "\n");
    pad();
    readPath(file, { ...a, fresh: true });
    assert.equal(retrievalStats(dir).afterDenyRequests, 2);
    pad();
    readPath(file, { ...a, fresh: true });
    assert.equal(retrievalStats(dir).afterDenyRequests, 0);
    assert.equal(retrievalStats(dir).freshReads, 2);
});
