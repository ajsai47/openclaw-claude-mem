import type { MemoryCallerAuthority, MemoryOriginClass } from "./types.js";
export type ProvenanceAssessment = {
    originClass: MemoryOriginClass;
    networkTainted: boolean;
    quarantined: boolean;
    quarantineReason?: string;
};
export declare function looksLikePromptInjection(text: string): boolean;
export declare function looksLikeSecretLeak(text: string): boolean;
export declare function classifyOriginClass(params: {
    attribution?: string;
    tags?: readonly string[];
    originClass?: MemoryOriginClass;
    networkTainted?: boolean;
}): MemoryOriginClass;
export declare function assessProvenance(params: {
    text: string;
    attribution?: string;
    tags?: readonly string[];
    originClass?: MemoryOriginClass;
    networkTainted?: boolean;
    quarantineUntrusted: boolean;
}): ProvenanceAssessment;
export declare function normalizeAgentId(agentId: string): string;
export type AudienceScope = {
    allowed: true;
    mode: "operator";
} | {
    allowed: true;
    mode: "owner-private";
    agentId: string;
} | {
    allowed: true;
    mode: "conversation";
    agentId: string;
    sessionKey: string;
    sessionId: string;
} | {
    allowed: false;
    reason: string;
};
export declare function resolveAudienceReadScope(authority: MemoryCallerAuthority, requestedAgentId: string): AudienceScope;
