import type matter from "gray-matter";
/** gray-matter, loaded on first use. */
export declare function grayMatter(): typeof matter;
/** Parse YAML/JSON concept metadata without dispatching executable engines. */
export declare function parseFrontmatter(content: string): matter.GrayMatterFile<string>;
