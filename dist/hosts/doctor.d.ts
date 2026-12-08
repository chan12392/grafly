export declare function hostDoctor(root: string, options?: {
    home?: string;
    readOnly?: boolean;
    contextDir?: string;
    probe?: (host: string) => { version?: string; error?: string };
}): {
    path: string;
    ok: boolean;
    hosts: { host: string; version: string | null; previous: string | null; changed: boolean; issues: string[] }[];
};
