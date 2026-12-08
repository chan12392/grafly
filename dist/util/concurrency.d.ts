/** Run `fn` over `items` with at most `limit` in flight, preserving result order. */
export declare function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]>;
