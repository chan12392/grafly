import type { BrainRule } from './link.js';
export declare function normalizedRule(text: string): string;
export declare function ruleKey(rule: Pick<BrainRule, 'symbol' | 'rule' | 'sourceUrl' | 'source'>): string;
export declare function reasonField(why: unknown): { why?: string };
