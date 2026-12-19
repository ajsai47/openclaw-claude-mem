import type { MemoryOriginClass } from "./types.js";
export type ObservationRow = {
    id: string;
    agent_id: string;
    session_id: string | null;
    session_key: string | null;
    project_key: string | null;
    source: "memory" | "sessions";
    kind: string;
    title: string | null;
    subject: string | null;
    text: string;
    excerpt: string | null;
    tags: string;
    triggers: string | null;
    importance: number;
    origin_class: MemoryOriginClass;
    attribution: string | null;
    network_tainted: number;
    quarantined: number;
    quarantine_reason: string | null;
    slot_key: string | null;
    superseded_by: string | null;
    superseded_at: number | null;
    observed_at: number;
    created_at: number;
    revision: number;
};
export type StoreObservationInput = {
    agentId: string;
    text: string;
    title?: string;
    excerpt?: string;
    kind?: string;
    subject?: string;
    tags?: readonly string[];
    triggers?: string;
    projectKey?: string | null;
    source?: "memory" | "sessions";
    sessionId?: string | null;
    sessionKey?: string | null;
    importance?: number;
    attribution?: string;
    originClass?: MemoryOriginClass;
    networkTainted?: boolean;
    observedAt?: number;
    quarantineUntrusted?: boolean;
};
export type StoreObservationOutput = {
    status: "stored";
    id: string;
    revision: number;
    supersededIds: string[];
    quarantined: false;
} | {
    status: "quarantined";
    id: string;
    reason: string;
    quarantined: true;
};
export type SearchObservationsInput = {
    agentId: string;
    query: string;
    maxResults: number;
    minScore?: number;
    offset?: number;
    sources?: readonly ("memory" | "sessions")[];
    activeProjectKeys?: readonly string[];
    strictProjectIsolation?: boolean;
    conversationScope?: {
        sessionKey: string;
        sessionId: string;
    };
    includeQuarantined?: boolean;
    nowMs?: number;
};
export type ScoredObservation = {
    row: ObservationRow;
    score: number;
    superseded: boolean;
};
export declare class ClaudeMemSqliteStore {
    private db;
    private closed;
    readonly dbPath: string;
    constructor(dbPath: string);
    private assertOpen;
    private initializeSchema;
    store(input: StoreObservationInput): StoreObservationOutput;
    search(input: SearchObservationsInput): {
        items: ScoredObservation[];
        totalMatches: number;
    };
    candidates(params: {
        agentId: string;
        kind: "trigger" | "project";
        limit: number;
        activeProjectKeys?: readonly string[];
        conversationScope?: {
            sessionKey: string;
            sessionId: string;
        };
    }): ObservationRow[];
    getById(params: {
        agentId: string;
        id: string;
        conversationScope?: {
            sessionKey: string;
            sessionId: string;
        };
        includeQuarantined?: boolean;
    }): ObservationRow | null;
    forget(agentId: string, id: string): boolean;
    recordSessionSummary(params: {
        sessionId: string;
        agentId: string;
        sessionKey?: string;
        projectKey?: string | null;
        summary: string;
        messageCount: number;
        drainedMs: number;
    }): void;
    stats(agentId: string): {
        activeObservations: number;
        supersededObservations: number;
        quarantinedObservations: number;
        sessionSummaries: number;
    };
    isOpen(): boolean;
    close(): void;
}
