// Identity of the installed Grafly code. A long-lived process keeps the modules it
// loaded at startup, so a resident service or a stored answer from before an
// upgrade (or a direct edit of dist/) is recognised by comparing this stamp.
import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const DIST = fileURLToPath(new URL("../", import.meta.url));
const CODE_FILE = /\.(?:js|json|node)$/;
let stamp;
/** Hash of every runtime file's path, mtime and size under dist/; "" when unreadable. */
export function codeStamp() {
    if (stamp !== undefined)
        return stamp;
    const hash = createHash("sha256");
    const walk = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
            const path = join(dir, entry.name);
            if (entry.isDirectory())
                walk(path);
            else if (CODE_FILE.test(entry.name)) {
                const s = statSync(path);
                hash.update(`${relative(DIST, path)}\0${s.mtimeMs}\0${s.size}\n`);
            }
        }
    };
    try {
        walk(DIST);
        stamp = hash.digest("hex").slice(0, 24);
    }
    catch {
        stamp = "";
    }
    return stamp;
}
