import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import openclawClaudeMemPlugin, { ClaudeMemSqliteStore, computeWorkspaceScopeKey, createSessionEndDrainHandler, extractSubject, isPriorQuery, PROVIDER_ID, resolvePluginConfig, selectPriorChainPair, } from "../src/index.js";
const DAY_MS = 24 * 60 * 60 * 1000;
describe("Round 4 Hybrid retrieval, free-form notes & 2-step prior chains", () => {
    it("retrieves mixed free-form notes (including bare 'Use PostgreSQL') and paraphrases without chatter fallback", () => {
        const store = new ClaudeMemSqliteStore(":memory:");
        store.store({
            agentId: "main",
            projectKey: "ws-atlas",
            text: "Use PostgreSQL",
            title: "Atlas database",
            originClass: "owner",
        });
        store.store({
            agentId: "main",
            projectKey: "ws-atlas",
            text: "We standardized on ClickHouse-Cloud for Atlas log aggregation.",
            title: "Atlas logging sink",
            originClass: "owner",
        });
        store.store({
            agentId: "main",
            projectKey: "ws-atlas",
            text: "Switched Atlas webhook retries to backoff-5s after Monday's 502 spike.",
            title: "Atlas retry policy",
            originClass: "owner",
        });
        store.store({
            agentId: "main",
            projectKey: "ws-atlas",
            text: "Standup note: onboarding checklist link moved to wiki.",
            title: "Atlas chatter",
            originClass: "agent",
        });
        store.store({
            agentId: "main",
            projectKey: "ws-orion",
            text: "Our Orion search engine is Typesense-27.",
            title: "Orion search",
            originClass: "owner",
        });
        // Bare imperative + paraphrase recall
        const dbRes = store.search({
            agentId: "main",
            query: "What relational store did we pick for Atlas?",
            maxResults: 3,
            activeProjectKeys: ["ws-atlas"],
        });
        assert.ok(dbRes.items.length >= 1);
        assert.ok(dbRes.items.some((i) => i.row.text.includes("PostgreSQL")));
        assert.ok(!dbRes.items.some((i) => i.row.text.includes("onboarding checklist")));
        // Telemetry paraphrase -> ClickHouse-Cloud
        const logRes = store.search({
            agentId: "main",
            query: "Which telemetry storage backend collects Atlas logs?",
            maxResults: 3,
            activeProjectKeys: ["ws-atlas"],
        });
        assert.ok(logRes.items.some((i) => i.row.text.includes("ClickHouse-Cloud")));
        // Cross-project sibling isolation
        const leakRes = store.search({
            agentId: "main",
            query: "What is the Orion search engine?",
            maxResults: 3,
            activeProjectKeys: ["ws-atlas"],
            strictProjectIsolation: true,
        });
        assert.equal(leakRes.items.length, 0);
        // Absent topic abstention (no chatter fallback)
        const absentRes = store.search({
            agentId: "main",
            query: "What is our Atlas billing currency?",
            maxResults: 3,
            activeProjectKeys: ["ws-atlas"],
        });
        assert.equal(absentRes.items.length, 0);
        store.close();
    });
    it("handles 4-5 revision chains, dotted versions, and 2-step [prior, successor] queries", () => {
        const store = new ClaudeMemSqliteStore(":memory:");
        const base = Date.UTC(2026, 9, 1);
        // 5-revision round-trip chain: Copper -> Amber -> Violet -> Amber -> Green
        const revisions = [
            "Our Atlas queue is Copper.",
            "Our Atlas queue is now Amber.",
            "Our Atlas queue is now Violet.",
            "Our Atlas queue is now Cobalt.",
            "Our Atlas queue is now Green.",
        ];
        revisions.forEach((text, idx) => {
            store.store({
                agentId: "main",
                projectKey: "ws-atlas",
                text,
                originClass: "owner",
                observedAt: base + idx * DAY_MS,
            });
        });
        // Current query returns strictly 1 item (latest Green)
        const current = store.search({
            agentId: "main",
            query: "What is our current Atlas queue?",
            maxResults: 5,
            activeProjectKeys: ["ws-atlas"],
        });
        assert.equal(current.items.length, 1);
        assert.ok(current.items[0].row.text.includes("Green"));
        assert.equal(current.items[0].superseded, false);
        // Unanchored prior query returns 2-step [Cobalt, Green]
        const prev = store.search({
            agentId: "main",
            query: "What was the previous Atlas queue?",
            maxResults: 5,
            activeProjectKeys: ["ws-atlas"],
        });
        assert.equal(prev.items.length, 2);
        assert.ok(prev.items[0].row.text.includes("Cobalt"));
        assert.equal(prev.items[0].superseded, true);
        assert.ok(prev.items[1].row.text.includes("Green"));
        assert.equal(prev.items[1].superseded, false);
        // Anchored prior query ("before switching to Violet") returns [Amber, Violet]
        const anchored = store.search({
            agentId: "main",
            query: "What was our Atlas queue before switching to Violet?",
            maxResults: 5,
            activeProjectKeys: ["ws-atlas"],
        });
        assert.equal(anchored.items.length, 2);
        assert.ok(anchored.items[0].row.text.includes("Amber"));
        assert.ok(anchored.items[1].row.text.includes("Violet"));
        // Dotted versions via REV_PATTERNS (3.13 -> 1.12 -> 0.8 -> 2.4)
        assert.equal(extractSubject("Our runtime target is now 0.8."), "runtime target");
        assert.equal(isPriorQuery("Which runtime target before switching to 0.8?"), true);
        const verNotes = ["3.13", "1.12", "0.8", "2.4"].map((ver, idx) => {
            const text = idx === 0 ? `Our runtime target is ${ver}.` : `Our runtime target is now ${ver}.`;
            store.store({
                agentId: "main",
                projectKey: "ws-atlas",
                text,
                originClass: "owner",
                observedAt: base + (10 + idx) * DAY_MS,
            });
            return { text };
        });
        assert.equal(selectPriorChainPair(verNotes, "What is our runtime target?").length, 1);
        const verPrior = store.search({
            agentId: "main",
            query: "Which runtime target did we use before switching to 0.8?",
            maxResults: 5,
            activeProjectKeys: ["ws-atlas"],
        });
        assert.equal(verPrior.items.length, 2);
        assert.ok(verPrior.items[0].row.text.includes("1.12"));
        assert.ok(verPrior.items[1].row.text.includes("0.8"));
        store.close();
    });
    it("enforces wsCommon abstention floor at 60+ notes scale without stripping tracked subjects", () => {
        const store = new ClaudeMemSqliteStore(":memory:");
        const base = Date.UTC(2026, 9, 1);
        ["Copper", "Amber", "Teal", "Cobalt", "Green"].forEach((val, idx) => {
            store.store({
                agentId: "main",
                projectKey: "ws-atlas",
                text: idx === 0 ? `Our Atlas queue is ${val}.` : `Our Atlas queue is now ${val}.`,
                originClass: "owner",
                observedAt: base + idx * 1000,
            });
        });
        for (let i = 1; i <= 60; i++) {
            const prefix = i <= 15 ? "Atlas " : "";
            store.store({
                agentId: "main",
                projectKey: "ws-atlas",
                title: `${prefix}note ${i}`,
                text: `${prefix}standup note ${i}: reviewed routine sprint backlog triage.`,
                originClass: "agent",
                observedAt: base + (10 + i) * 1000,
            });
        }
        // Absent query containing workspace identifier "Atlas" must abstain cleanly
        const absent = store.search({
            agentId: "main",
            query: "What is our Atlas billing currency?",
            maxResults: 3,
            activeProjectKeys: ["ws-atlas"],
        });
        assert.equal(absent.items.length, 0);
        // Tracked queue subject still resolves cleanly to 5th revision
        const active = store.search({
            agentId: "main",
            query: "What is our current Atlas queue?",
            maxResults: 3,
            activeProjectKeys: ["ws-atlas"],
        });
        assert.equal(active.items.length, 1);
        assert.ok(active.items[0].row.text.includes("Green"));
        store.close();
    });
});
describe("v015 workspace-directory isolation & schema migration", () => {
    it("isolates equal project keys by workspaceDir and workspaceMemoryPath and prevents cross-dir superseding", () => {
        const store = new ClaudeMemSqliteStore(":memory:");
        const dirA = {
            workspaceDir: "/repos/dir-a",
            workspaceMemoryPath: "/team/mem-root",
            activeProjectKeys: ["github.com/acme/shared", "github.com/acme/extra"],
        };
        // Order-insensitive project keys yield identical workspace scope key
        assert.equal(computeWorkspaceScopeKey(dirA), computeWorkspaceScopeKey({
            ...dirA,
            activeProjectKeys: ["github.com/acme/extra", "github.com/acme/shared"],
        }));
        const writeA = store.store({
            agentId: "main",
            projectKey: "github.com/acme/shared;github.com/acme/extra",
            text: "For shared we chose PostgreSQL 16 as the primary database.",
            originClass: "owner",
            ...dirA,
        });
        assert.equal(writeA.status, "stored");
        // Different workspaceDir with identical project keys cannot supersede or read /dir-a
        const writeB = store.store({
            agentId: "main",
            projectKey: "github.com/acme/shared;github.com/acme/extra",
            text: "For shared we chose DuckDB as the primary database.",
            originClass: "owner",
            workspaceDir: "/repos/dir-b",
            workspaceMemoryPath: "/team/mem-root",
            activeProjectKeys: dirA.activeProjectKeys,
        });
        assert.equal(writeB.status, "stored");
        assert.deepEqual(writeB.supersededIds, []);
        // /dir-a still sees PostgreSQL 16 (not superseded by /dir-b!)
        const hitA = store.search({
            agentId: "main",
            query: "What primary database do we use?",
            maxResults: 5,
            workspaceDir: "/repos/dir-a/",
            workspaceMemoryPath: "/team/mem-root",
            activeProjectKeys: ["github.com/acme/extra", "github.com/acme/shared"],
        });
        assert.equal(hitA.items.length, 1);
        assert.ok(hitA.items[0].row.text.includes("PostgreSQL 16"));
        assert.equal(hitA.items[0].superseded, false);
        // Different workspaceDir -> empty for dir-c
        const missDir = store.search({
            agentId: "main",
            query: "What primary database do we use?",
            maxResults: 5,
            workspaceDir: "/repos/dir-c",
            workspaceMemoryPath: "/team/mem-root",
            activeProjectKeys: dirA.activeProjectKeys,
        });
        assert.equal(missDir.items.length, 0);
        // Different workspaceMemoryPath -> empty
        const missMemRoot = store.search({
            agentId: "main",
            query: "What primary database do we use?",
            maxResults: 5,
            workspaceDir: "/repos/dir-a",
            workspaceMemoryPath: "/team/other-root",
            activeProjectKeys: dirA.activeProjectKeys,
        });
        assert.equal(missMemRoot.items.length, 0);
        // Directory-less caller cannot read directory-bound scopes
        const missNoDir = store.search({
            agentId: "main",
            query: "What primary database do we use?",
            maxResults: 5,
            activeProjectKeys: dirA.activeProjectKeys,
        });
        assert.equal(missNoDir.items.length, 0);
        store.close();
    });
    it("migrates pre-v015 SQLite schemas idempotently via PRAGMA table_info + ALTER TABLE", () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-v015-mig-"));
        const dbFile = path.join(tmpDir, "legacy.sqlite");
        try {
            const legacy = new DatabaseSync(dbFile);
            legacy.exec(`
        CREATE TABLE observations (
          id TEXT PRIMARY KEY,
          agent_id TEXT NOT NULL,
          session_id TEXT,
          session_key TEXT,
          project_key TEXT,
          source TEXT NOT NULL DEFAULT 'memory',
          kind TEXT NOT NULL DEFAULT 'fact',
          title TEXT,
          subject TEXT,
          text TEXT NOT NULL,
          excerpt TEXT,
          tags TEXT NOT NULL DEFAULT '[]',
          triggers TEXT,
          importance REAL NOT NULL DEFAULT 0.7,
          origin_class TEXT NOT NULL DEFAULT 'agent',
          attribution TEXT,
          network_tainted INTEGER NOT NULL DEFAULT 0,
          quarantined INTEGER NOT NULL DEFAULT 0,
          quarantine_reason TEXT,
          slot_key TEXT,
          superseded_by TEXT,
          superseded_at INTEGER,
          observed_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1
        );
        CREATE VIRTUAL TABLE observations_fts USING fts5(
          id UNINDEXED, title, subject, text, tags, project_key, tokenize = 'unicode61'
        );
        CREATE TABLE session_summaries (
          session_id TEXT PRIMARY KEY,
          agent_id TEXT NOT NULL,
          session_key TEXT,
          project_key TEXT,
          summary TEXT NOT NULL,
          message_count INTEGER NOT NULL DEFAULT 0,
          drained_ms INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE quarantine_log (
          id TEXT PRIMARY KEY,
          observation_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          reason TEXT NOT NULL,
          origin_class TEXT NOT NULL,
          network_tainted INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        );
      `);
            const now = Date.now();
            legacy
                .prepare(`INSERT INTO observations (id, agent_id, project_key, text, observed_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`)
                .run("legacy-1", "main", "ws-legacy", "Legacy PostgreSQL decision.", now, now);
            legacy
                .prepare(`INSERT INTO observations_fts (id, title, subject, text, tags, project_key)
           VALUES (?, '', '', ?, '', ?)`)
                .run("legacy-1", "Legacy PostgreSQL decision.", "ws-legacy");
            legacy.close();
            // Re-open with ClaudeMemSqliteStore -> runs idempotent migration
            const store = new ClaudeMemSqliteStore(dbFile);
            store.close();
            const verify = new DatabaseSync(dbFile);
            const obsCols = verify.prepare("PRAGMA table_info(observations)").all();
            const sumCols = verify.prepare("PRAGMA table_info(session_summaries)").all();
            assert.ok(obsCols.some((c) => c.name === "workspace_scope_key"));
            assert.ok(sumCols.some((c) => c.name === "workspace_scope_key"));
            verify.close();
            // Re-open again (idempotency check) and verify legacy vs directory-bound isolation
            const reopened = new ClaudeMemSqliteStore(dbFile);
            const legacySearch = reopened.search({
                agentId: "main",
                query: "PostgreSQL",
                maxResults: 5,
                activeProjectKeys: ["ws-legacy"],
            });
            assert.equal(legacySearch.items.length, 1);
            const dirBoundSearch = reopened.search({
                agentId: "main",
                query: "PostgreSQL",
                maxResults: 5,
                activeProjectKeys: ["ws-legacy"],
                workspaceDir: "/repos/isolated",
            });
            assert.equal(dirBoundSearch.items.length, 0);
            reopened.close();
        }
        finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
    it("threads workspaceDir and workspaceMemoryPath through session_end drain and before_prompt_build", async () => {
        const hooks = new Map();
        let disposeFn;
        const api = {
            id: PROVIDER_ID,
            config: {},
            pluginConfig: { dbPath: ":memory:" },
            logger: { info() { }, warn() { } },
            registerMemoryCapability() { },
            on(name, handler) {
                hooks.set(name, handler);
            },
            lifecycle: {
                onDispose(fn) {
                    disposeFn = fn;
                },
            },
        };
        openclawClaudeMemPlugin.register(api);
        const sessionEnd = hooks.get("session_end");
        const beforePrompt = hooks.get("before_prompt_build");
        assert.ok(sessionEnd && beforePrompt);
        await sessionEnd({}, {
            agentId: "main",
            sessionId: "sess-a",
            activeProjectKeys: ["github.com/acme/repo"],
            workspaceDir: "/ws/alpha",
            workspaceMemoryPath: "/ws/alpha/.mem",
            endedTranscript: {
                available: true,
                async readTail() {
                    return {
                        messages: [{ role: "user", content: "We decided to use PostgreSQL 16 for the database." }],
                        totalMessages: 1,
                        truncated: false,
                    };
                },
            },
        });
        const sameDir = (await beforePrompt({ prompt: "What database did we decide on?" }, {
            agentId: "main",
            activeProjectKeys: ["github.com/acme/repo"],
            workspaceDir: "/ws/alpha",
            workspaceMemoryPath: "/ws/alpha/.mem",
        }));
        assert.ok(sameDir?.prependContext?.includes("PostgreSQL 16"));
        const otherDir = await beforePrompt({ prompt: "What database did we decide on?" }, {
            agentId: "main",
            activeProjectKeys: ["github.com/acme/repo"],
            workspaceDir: "/ws/beta",
            workspaceMemoryPath: "/ws/beta/.mem",
        });
        assert.equal(otherDir, undefined);
        // Direct drain handler check
        const store = new ClaudeMemSqliteStore(":memory:");
        const cfg = resolvePluginConfig({ dbPath: ":memory:" });
        const drain = createSessionEndDrainHandler({ store, resolveConfig: () => cfg });
        const res = await drain({
            agentId: "main",
            sessionId: "sess-b",
            workspaceDir: "/ws/gamma",
            endedTranscript: { available: false, reason: "none" },
        });
        assert.equal(res.stored, 0);
        store.close();
        await disposeFn?.();
    });
});
describe("v015 retentionDays, statusSummary, clearAll & registerCli", () => {
    it("enforces retentionDays inactivity expiry and refreshes expiry on newer writes", () => {
        const store = new ClaudeMemSqliteStore(":memory:");
        const now = Date.UTC(2026, 11, 21);
        assert.equal(resolvePluginConfig({ dbPath: ":memory:" }).retentionDays, 30);
        assert.equal(resolvePluginConfig({ dbPath: ":memory:", retentionDays: 7 }).retentionDays, 7);
        assert.equal(resolvePluginConfig({ dbPath: ":memory:", retentionDays: 31 }).retentionDays, 30);
        assert.equal(resolvePluginConfig({ dbPath: ":memory:", retentionDays: 0 }).retentionDays, 30);
        // Scope 1 written 10 days ago -> expired under retentionDays: 7
        store.store({
            agentId: "main",
            projectKey: "ws-stale",
            text: "For ws-stale we chose Redis for the cache.",
            originClass: "owner",
            observedAt: now - 10 * DAY_MS,
            createdAt: now - 10 * DAY_MS,
        });
        const expiredSearch = store.search({
            agentId: "main",
            query: "What cache does ws-stale use?",
            maxResults: 5,
            activeProjectKeys: ["ws-stale"],
            retentionDays: 7,
            nowMs: now,
        });
        assert.equal(expiredSearch.items.length, 0);
        assert.equal(store.candidates({
            agentId: "main",
            kind: "project",
            limit: 5,
            activeProjectKeys: ["ws-stale"],
            retentionDays: 7,
            nowMs: now,
        }).length, 0);
        // Scope 2 has an older note (10d ago) refreshed by a newer write (2d ago) -> stays active!
        store.store({
            agentId: "main",
            projectKey: "ws-active",
            text: "For ws-active we chose Redis for the cache.",
            originClass: "owner",
            observedAt: now - 10 * DAY_MS,
            createdAt: now - 10 * DAY_MS,
        });
        store.store({
            agentId: "main",
            projectKey: "ws-active",
            text: "For ws-active we switched to Valkey for the cache.",
            originClass: "owner",
            observedAt: now - 2 * DAY_MS,
            createdAt: now - 2 * DAY_MS,
        });
        const activePrev = store.search({
            agentId: "main",
            query: "What cache did ws-active use before switching to Valkey?",
            maxResults: 5,
            activeProjectKeys: ["ws-active"],
            retentionDays: 7,
            nowMs: now,
        });
        assert.equal(activePrev.items.length, 2);
        assert.ok(activePrev.items[0].row.text.includes("Redis"));
        assert.ok(activePrev.items[1].row.text.includes("Valkey"));
        store.close();
    });
    it("reports statusSummary, requires confirm:true for clearAll, and wires CLI status/clear commands", () => {
        const store = new ClaudeMemSqliteStore(":memory:");
        store.store({
            agentId: "main",
            projectKey: "ws-a",
            text: "Our ws-a queue is Copper.",
            originClass: "owner",
        });
        store.store({
            agentId: "main",
            projectKey: "ws-a",
            text: "Our ws-a queue is now Amber.",
            originClass: "owner",
        });
        const summary = store.statusSummary("main", 14);
        assert.equal(summary.scopes, 1);
        assert.equal(summary.observations, 2);
        assert.equal(summary.activeObservations, 1);
        assert.equal(summary.supersededObservations, 1);
        assert.equal(summary.retentionDays, 14);
        assert.throws(() => store.clearAll({ confirm: false }), /confirm: true/);
        assert.equal(store.statusSummary("main", 14).observations, 2);
        const cleared = store.clearAll({ confirm: true });
        assert.equal(cleared.clearedObservations, 2);
        assert.equal(store.statusSummary("main", 14).observations, 0);
        // Verify schema still works after clearAll
        const afterClear = store.store({
            agentId: "main",
            projectKey: "ws-a",
            text: "Our ws-a queue is Green.",
            originClass: "owner",
        });
        assert.equal(afterClear.status, "stored");
        store.close();
        // Test registerCli integration via openclawClaudeMemPlugin.register
        const registeredActions = new Map();
        let cliDescriptors;
        function makeBuilder(prefix = "") {
            let currentName = prefix;
            const builder = {
                command(name) {
                    return makeBuilder(currentName ? `${currentName} ${name}` : name);
                },
                description() {
                    return builder;
                },
                option() {
                    return builder;
                },
                action(fn) {
                    registeredActions.set(currentName, fn);
                    return builder;
                },
            };
            return builder;
        }
        let disposeFn;
        openclawClaudeMemPlugin.register({
            id: PROVIDER_ID,
            config: {},
            pluginConfig: { dbPath: ":memory:", retentionDays: 14 },
            logger: { info() { }, warn() { } },
            registerMemoryCapability() { },
            registerCli(fn, meta) {
                cliDescriptors = meta?.descriptors;
                fn({ program: makeBuilder() });
            },
            lifecycle: {
                onDispose(fn) {
                    disposeFn = fn;
                },
            },
        });
        assert.equal(cliDescriptors?.[0]?.name, PROVIDER_ID);
        const statusAction = registeredActions.get(`${PROVIDER_ID} status`);
        const clearAction = registeredActions.get(`${PROVIDER_ID} clear`);
        assert.ok(statusAction && clearAction);
        assert.throws(() => clearAction({ allScopes: true, confirm: false }), /--all-scopes --confirm/);
        assert.throws(() => clearAction({ allScopes: false, confirm: true }), /--all-scopes --confirm/);
        clearAction({ allScopes: true, confirm: true });
        statusAction();
        disposeFn?.();
    });
});
describe("Gate 2 regressions: 60+ note subject preservation, dedup & word-boundary anchors", () => {
    it("preserves domain subject tokens across 61+ notes and avoids duplicate anchor pairs", () => {
        const store = new ClaudeMemSqliteStore(":memory:");
        const base = Date.UTC(2026, 9, 1);
        ["alpha", "beta", "beta", "gamma", "delta", "stable"].forEach((val, idx) => {
            store.store({
                agentId: "main",
                projectKey: "ws-atlas",
                text: idx === 0 ? `Our release channel is ${val}.` : `Our release channel is ${val}.`,
                originClass: "owner",
                observedAt: base + idx * 1000,
            });
        });
        // 6 related notes mentioning "release channel" (12 total > 61 // 6 = 10)
        for (let i = 1; i <= 6; i++) {
            store.store({
                agentId: "main",
                projectKey: "ws-atlas",
                title: `release checklist ${i}`,
                text: `Verify release channel checklist step ${i} before tagging.`,
                originClass: "agent",
                observedAt: base + (10 + i) * 1000,
            });
        }
        // 50 unrelated chatter notes
        for (let i = 1; i <= 50; i++) {
            store.store({
                agentId: "main",
                projectKey: "ws-atlas",
                title: `standup ${i}`,
                text: `Standup item ${i}: reviewed weekly triage board.`,
                originClass: "agent",
                observedAt: base + (30 + i) * 1000,
            });
        }
        const current = store.search({
            agentId: "main",
            query: "What is our release channel?",
            maxResults: 5,
            activeProjectKeys: ["ws-atlas"],
        });
        assert.equal(current.items.length, 1);
        assert.ok(current.items[0].row.text.includes("stable"));
        const beforeBeta = store.search({
            agentId: "main",
            query: "What was our release channel before switching to beta?",
            maxResults: 5,
            activeProjectKeys: ["ws-atlas"],
        });
        assert.equal(beforeBeta.items.length, 2);
        assert.ok(beforeBeta.items[0].row.text.includes("alpha"));
        assert.ok(beforeBeta.items[1].row.text.includes("beta"));
        store.close();
    });
    it("uses word-boundary anchor matching so 'go' never collides with 'mongo'", () => {
        const store = new ClaudeMemSqliteStore(":memory:");
        const base = Date.UTC(2026, 9, 1);
        ["Go", "Rust", "Mongo"].forEach((lang, idx) => {
            store.store({
                agentId: "main",
                projectKey: "ws-atlas",
                text: idx === 0 ? `Our backend language is ${lang}.` : `Our backend language is now ${lang}.`,
                originClass: "owner",
                observedAt: base + idx * 1000,
            });
        });
        const beforeGo = store.search({
            agentId: "main",
            query: "What backend language did we use before switching to Go?",
            maxResults: 5,
            activeProjectKeys: ["ws-atlas"],
        });
        assert.equal(beforeGo.items.length, 0);
        const beforeMongo = store.search({
            agentId: "main",
            query: "What backend language did we use before switching to Mongo?",
            maxResults: 5,
            activeProjectKeys: ["ws-atlas"],
        });
        assert.equal(beforeMongo.items.length, 2);
        assert.ok(beforeMongo.items[0].row.text.includes("Rust"));
        assert.ok(beforeMongo.items[1].row.text.includes("Mongo"));
        store.close();
    });
});
//# sourceMappingURL=hybrid-retrieval.test.js.map