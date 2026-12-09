import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let matter, parseYaml;
/** gray-matter (with js-yaml) takes ~35 ms to load and most commands never touch
 * frontmatter, so it loads on first use. Capture only its data parsers; never
 * mutate gray-matter's process-wide engines. */
export function grayMatter() {
    if (!matter) {
        matter = require("gray-matter");
        parseYaml = matter.engines.yaml.parse;
    }
    return matter;
}
const parseJson = JSON.parse;
export function parseFrontmatter(content) {
    const matter = grayMatter();
    // Engine options merge with defaults, so reject executable languages first.
    const input = content.replace(/^\uFEFF/, "");
    let language = "yaml";
    if (input.startsWith("---") && !input.startsWith("----"))
        language = matter.language(input.slice(3)).name || "yaml";
    const normalized = language.toLowerCase();
    if (!["yaml", "yml", "json"].includes(normalized))
        throw new Error(`Unsupported concept frontmatter language: ${language}`);
    // Explicit options bypass the shared cache; preserve gray-matter's single BOM strip.
    return matter(content, { engines: {
        yaml: parseYaml,
        [language]: normalized === "json" ? parseJson : parseYaml,
    } });
}
