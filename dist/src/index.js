import os from "node:os";
import path from "node:path";
import { createClaudeMemProviderRuntime, PROVIDER_ID } from "./provider-runtime.js";
import { createSessionEndDrainHandler, SESSION_END_DRAIN_BUDGET_MS } from "./session-drain.js";
import { ClaudeMemSqliteStore, normalizeRetentionDays } from "./sqlite-store.js";
export * from "./types.js";
export * from "./project-key.js";
export * from "./provenance.js";
export * from "./supersede.js";
export * from "./sqlite-store.js";
export * from "./provider-runtime.js";
export * from "./session-drain.js";
export function resolvePluginConfig(raw, resolvePath) {
    const defaultDb = path.join(os.homedir(), ".openclaw", "memory", "claude-mem.sqlite");
    const rawDbPath = typeof raw?.dbPath === "string" && raw.dbPath.trim() ? raw.dbPath.trim() : defaultDb;
    const dbPath = rawDbPath === ":memory:"
        ? ":memory:"
        : resolvePath
            ? resolvePath(rawDbPath)
            : rawDbPath.startsWith("~/")
                ? path.join(os.homedir(), rawDbPath.slice(2))
                : rawDbPath;
    const rawBudget = typeof raw?.sessionEndDrainBudgetMs === "number" && Number.isFinite(raw.sessionEndDrainBudgetMs)
        ? Math.floor(raw.sessionEndDrainBudgetMs)
        : SESSION_END_DRAIN_BUDGET_MS;
    return {
        dbPath,
        autoCapture: raw?.autoCapture !== false,
        autoRecall: raw?.autoRecall !== false,
        strictProjectIsolation: raw?.strictProjectIsolation !== false,
        quarantineUntrusted: raw?.quarantineUntrusted !== false,
        sessionEndDrainBudgetMs: Math.min(SESSION_END_DRAIN_BUDGET_MS, Math.max(100, rawBudget)),
        captureMaxChars: typeof raw?.captureMaxChars === "number" && raw.captureMaxChars >= 100
            ? Math.min(65536, Math.floor(raw.captureMaxChars))
            : 4000,
        recallMaxChars: typeof raw?.recallMaxChars === "number" && raw.recallMaxChars >= 100
            ? Math.min(16384, Math.floor(raw.recallMaxChars))
            : 1200,
        retentionDays: normalizeRetentionDays(typeof raw?.retentionDays === "number" ? raw.retentionDays : undefined),
    };
}
const openclawClaudeMemPlugin = {
    id: PROVIDER_ID,
    name: "Claude-Mem Memory",
    description: "Local SQLite FTS5 memory provider compatible with Claude-Mem, featuring provenance quarantine, Git projectKey isolation, preference superseding, and bounded 2s session_end drain.",
    kind: "memory",
    register(api) {
        const config = resolvePluginConfig(api.pluginConfig, api.resolvePath);
        const store = new ClaudeMemSqliteStore(config.dbPath);
        const resolveConfig = () => config;
        const providerRuntime = createClaudeMemProviderRuntime({
            providerId: PROVIDER_ID,
            store,
            resolveConfig,
            logger: api.logger,
        });
        api.registerMemoryCapability({
            providerRuntime,
            recallToolNames: ["memory_search", "memory_get"],
            deterministicRecallToolName: "memory_search",
            supportsPrivateTranscriptRecall: true,
        });
        const handleSessionEnd = createSessionEndDrainHandler({
            store,
            resolveConfig,
            logger: api.logger,
        });
        api.registerCli?.(({ program }) => {
            const command = program
                .command(PROVIDER_ID)
                .description("Manage Claude-Mem local history in this profile");
            command
                .command("status")
                .description("Count stored observations and scopes without printing content")
                .action(() => {
                console.log(JSON.stringify(store.statusSummary(undefined, config.retentionDays)));
            });
            command
                .command("clear")
                .description("Delete saved Claude-Mem observations and session summaries in this profile.")
                .option("--all-scopes", "Include every local scope in this profile")
                .option("--confirm", "Confirm deletion of saved observations and summaries")
                .action((flags) => {
                if (!flags?.allScopes || !flags?.confirm) {
                    throw new Error("Review status first. Clearing all scopes requires --all-scopes --confirm.");
                }
                const result = store.clearAll({ confirm: true });
                console.log(`Cleared ${result.clearedObservations} observations and ${result.clearedSummaries} session summaries for this profile. ` +
                    "Existing chats may still send earlier notes to the model. Start a fresh chat to avoid replaying that history.");
            });
        }, {
            descriptors: [
                {
                    name: PROVIDER_ID,
                    description: "Manage Claude-Mem local history in this profile",
                    hasSubcommands: true,
                },
            ],
        });
        api.on?.("session_end", async (_event, ctx) => {
            return await handleSessionEnd(ctx);
        });
        api.on?.("before_prompt_build", async (event, ctx) => {
            if (!config.autoRecall || !store.isOpen()) {
                return undefined;
            }
            const prompt = typeof event.prompt === "string" ? event.prompt.trim() : "";
            if (prompt.length < 5) {
                return undefined;
            }
            const agentId = typeof ctx.agentId === "string" ? ctx.agentId : "main";
            const activeProjectKeys = Array.isArray(ctx.activeProjectKeys)
                ? ctx.activeProjectKeys
                : undefined;
            const workspaceDir = typeof ctx.workspaceDir === "string" ? ctx.workspaceDir : undefined;
            const workspaceMemoryPath = typeof ctx.workspaceMemoryPath === "string" ? ctx.workspaceMemoryPath : undefined;
            const { items } = store.search({
                agentId,
                query: prompt,
                maxResults: 3,
                minScore: 0.25,
                activeProjectKeys,
                strictProjectIsolation: config.strictProjectIsolation,
                workspaceDir,
                workspaceMemoryPath,
                retentionDays: config.retentionDays,
            });
            if (items.length === 0) {
                return undefined;
            }
            const lines = items.map((item, idx) => `${idx + 1}. [${item.row.kind}${item.row.project_key ? ` · ${item.row.project_key}` : ""}] ${item.row.text}`);
            return {
                prependContext: `<recalled-memories provider="${PROVIDER_ID}">\n${lines.join("\n")}\n</recalled-memories>`,
            };
        });
        api.lifecycle?.onDispose?.(async () => {
            store.close();
        });
        api.logger.info(`${PROVIDER_ID}: registered (db: ${config.dbPath})`);
    },
};
export default openclawClaudeMemPlugin;
//# sourceMappingURL=index.js.map