/** Local counters for the two retained log generations. Never store source or command text. */
import { createHash } from "node:crypto";
import { appendFileSync, lstatSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import { toTokens } from "../context/savings.js";
import { nearestGraflyRoot } from "../graph/root.js";
import safePath from "../util/safe-path.cjs";
import { lock } from "../util/retention.js";
import { archiveRoot } from "./retention.js";

const MAX_BYTES = 1536 * 1024;

export function projectKey(dir) {
    const path = resolve(dir);
    return createHash("sha256").update(process.platform === "win32" ? path.toLowerCase() : path).digest("hex");
}

export function commandProject(dir) {
    try { return projectKey(nearestGraflyRoot(dir).root); }
    catch { return projectKey(dir); }
}

function logSize(path) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("unsafe retrieval log");
    return stat?.size ?? 0;
}

export function recordRetrieval(project, kind, bytes, root = archiveRoot()) {
    try {
        const path = safePath.assertNoSymlinks(join(root, "retrieval.jsonl"));
        const line = JSON.stringify({ project, kind, bytes }) + "\n";
        const size = logSize(path);
        if (!size) mkdirSync(root, { recursive: true, mode: 0o700 });
        if (size + line.length > MAX_BYTES) {
            const rotation = lock(root);
            if (!rotation) return;
            try {
                if (logSize(path) + line.length > MAX_BYTES) renameSync(path, path + ".1");
            } finally { rotation.release(); }
        }
        appendFileSync(path, line, { mode: 0o600 });
    } catch { /* accounting must never change a tool result */ }
}

export function retrievalStats(dir, root = archiveRoot()) {
    const project = projectKey(dir);
    let saved = 0, outputRequests = 0, outputBytes = 0, freshReads = 0, freshBytes = 0, afterDenyRequests = 0;
    try {
        const path = safePath.assertNoSymlinks(join(root, "retrieval.jsonl"));
        for (const file of [path + ".1", path]) {
            const size = logSize(file);
            if (!size || size > MAX_BYTES + 1024) continue;
            for (const line of readFileSync(file, "utf8").split("\n")) {
                let event;
                try { event = JSON.parse(line); } catch { continue; }
                if (event?.project !== project || !Number.isSafeInteger(event.bytes) || event.bytes < 0) continue;
                switch (event.kind) {
                    case "saved": saved += event.bytes; break;
                    case "output": outputRequests++; outputBytes += event.bytes; break;
                    case "fresh": freshReads++; freshBytes += event.bytes; break;
                    case "afterDeny": afterDenyRequests++; break;
                }
            }
        }
    } catch { /* absent or inaccessible local log */ }
    return { estimatedSavedTokens: toTokens(saved), outputRequests, outputBytes, freshReads, freshBytes, afterDenyRequests };
}
