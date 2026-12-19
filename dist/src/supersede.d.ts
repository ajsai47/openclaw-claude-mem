export type ExtractedSlot = {
    slotKey: string;
    topic: string;
    subject: string;
};
export declare function isHistoricalQuery(query: string): boolean;
export declare function detectTopic(text: string): string | null;
export declare function extractSlot(params: {
    text: string;
    title?: string;
    subject?: string;
    kind?: string;
    projectKey?: string | null;
}): ExtractedSlot | null;
