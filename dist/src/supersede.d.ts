export type ExtractedSlot = {
    slotKey: string;
    topic: string;
    subject: string;
};
export declare const REV_PATTERNS: readonly RegExp[];
export declare function isHistoricalQuery(query: string): boolean;
export declare function isPriorQuery(query: string): boolean;
export declare function extractSubject(text: string): string | null;
export declare function selectPriorChainPair<T extends {
    text: string;
}>(chain: readonly T[], query: string): T[];
export declare function detectTopic(text: string): string | null;
export declare function extractSlot(params: {
    text: string;
    title?: string;
    subject?: string;
    kind?: string;
    projectKey?: string | null;
}): ExtractedSlot | null;
