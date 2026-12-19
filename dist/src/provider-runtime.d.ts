import type { ClaudeMemSqliteStore } from "./sqlite-store.js";
import type { ClaudeMemPluginConfig, MemoryProviderRuntime, OpenClawLogger } from "./types.js";
export declare const PROVIDER_ID = "openclaw-claude-mem";
export type ClaudeMemProviderRuntimeDeps = {
    providerId?: string;
    store: ClaudeMemSqliteStore;
    resolveConfig: () => ClaudeMemPluginConfig;
    logger?: OpenClawLogger;
};
export declare function createClaudeMemProviderRuntime(deps: ClaudeMemProviderRuntimeDeps): MemoryProviderRuntime;
