import type { BrainRule } from './link.js';
/** Display-only suggestions. A directory means no matching test was identified. */
export declare function checkCandidates(repo: string, rules: readonly BrainRule[]): {
    rule: string;
    suggestedTest: string;
}[];
