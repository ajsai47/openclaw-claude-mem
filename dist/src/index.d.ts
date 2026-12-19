import type { ClaudeMemPluginConfig, OpenClawPluginApi } from "./types.js";
export * from "./types.js";
export * from "./project-key.js";
export * from "./provenance.js";
export * from "./supersede.js";
export * from "./sqlite-store.js";
export * from "./provider-runtime.js";
export * from "./session-drain.js";
export declare function resolvePluginConfig(raw: Record<string, unknown> | undefined, resolvePath?: (input: string) => string): ClaudeMemPluginConfig;
declare const openclawClaudeMemPlugin: {
    id: string;
    name: string;
    description: string;
    kind: "memory";
    register(api: OpenClawPluginApi): void;
};
export default openclawClaudeMemPlugin;
