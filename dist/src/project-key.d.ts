export declare function escapeProjectKeyForAnnotation(value: string): string;
export declare function normalizeGitRemoteToProjectKey(remoteUrl: string): string | null;
export declare function normalizeProjectKey(raw: string | undefined | null): string | null;
export declare function normalizeActiveProjectKeys(keys: readonly string[] | undefined): string[];
export declare function extractProjectKeysFromTags(tags: readonly string[] | undefined): string[];
export declare function projectKeysMatch(storedProjectKey: string | null | undefined, activeKeys: readonly string[]): "exact" | "global" | "mismatch";
