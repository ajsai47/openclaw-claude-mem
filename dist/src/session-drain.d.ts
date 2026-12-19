import type { ClaudeMemSqliteStore } from "./sqlite-store.js";
import type { ClaudeMemPluginConfig, OpenClawLogger, PluginHookSessionContext } from "./types.js";
export declare const SESSION_END_DRAIN_BUDGET_MS = 2000;
export type SessionDrainResult = {
    stored: number;
    quarantined: number;
    timedOut: boolean;
    elapsedMs: number;
};
export declare function createSessionEndDrainHandler(deps: {
    store: ClaudeMemSqliteStore;
    resolveConfig: () => ClaudeMemPluginConfig;
    logger?: OpenClawLogger;
}): (ctx: PluginHookSessionContext) => Promise<SessionDrainResult>;
