import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { normalizeActiveProjectKeys, normalizeProjectKey, projectKeysMatch } from "./project-key.js";
import { assessProvenance, normalizeAgentId } from "./provenance.js";
import {
  detectTopic,
  extractSlot,
  extractSubject,
  isHistoricalQuery,
  isPriorQuery,
  selectPriorChainPair,
} from "./supersede.js";
import type { MemoryOriginClass } from "./types.js";

export type ObservationRow = {
  id: string;
  agent_id: string;
  workspace_scope_key: string;
  session_id: string | null;
  session_key: string | null;
  project_key: string | null;
  source: "memory" | "sessions";
  kind: string;
  title: string | null;
  subject: string | null;
  text: string;
  excerpt: string | null;
  tags: string; // JSON string[]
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
  createdAt?: number;
  quarantineUntrusted?: boolean;
  workspaceDir?: string | null;
  workspaceMemoryPath?: string | null;
  activeProjectKeys?: readonly string[];
};

export type StoreObservationOutput =
  | {
      status: "stored";
      id: string;
      revision: number;
      supersededIds: string[];
      quarantined: false;
    }
  | {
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
  conversationScope?: { sessionKey: string; sessionId: string };
  includeQuarantined?: boolean;
  nowMs?: number;
  workspaceDir?: string | null;
  workspaceMemoryPath?: string | null;
  retentionDays?: number;
};

export type StatusSummary = {
  scopes: number;
  observations: number;
  activeObservations: number;
  supersededObservations: number;
  quarantinedObservations: number;
  sessionSummaries: number;
  retentionDays: number;
};

export type ScoredObservation = {
  row: ObservationRow;
  score: number;
  superseded: boolean;
};

const STOP_WORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "been", "being",
  "what", "which", "who", "whom", "where", "when", "why", "how",
  "do", "does", "did", "we", "our", "us", "i", "my", "me", "you", "your",
  "in", "on", "at", "to", "for", "of", "with", "by", "from", "about",
  "as", "into", "through", "during", "this", "that", "these", "those",
  "and", "or", "but", "if", "then", "so", "it", "its", "currently", "now",
  "use", "using", "used", "have", "has", "had", "can", "could", "should",
  "would", "will", "pick", "picked", "chose", "choose", "selected", "select",
  "previous", "previously", "prior", "before", "earlier", "former", "formerly",
  "original", "originally", "first", "switching", "migrating", "reverting",
  "moving", "changing", "updating", "right", "current", "active", "all",
]);

const PROJECT_NOISE_TOKENS = new Set([
  "http", "https", "git", "github", "gitlab", "bitbucket", "com", "org", "net",
  "io", "path",
]);

const CONCEPT_CLUSTERS: readonly ReadonlySet<string>[] = [
  new Set([
    "database", "databases", "datastore", "relational", "sql", "postgres",
    "postgresql", "mysql", "sqlite", "duckdb", "mariadb", "cockroachdb",
    "transactional", "transactions", "db",
  ]),
  new Set(["cache", "caching", "cached", "redis", "valkey", "memcached", "dragonfly"]),
  new Set([
    "log", "logs", "logging", "telemetry", "aggregation", "observability",
    "monitoring", "metrics", "clickhouse", "datadog", "prometheus", "grafana", "sentry",
  ]),
  new Set([
    "image", "images", "picture", "pictures", "thumbnail", "thumbnails",
    "encoding", "format", "webp", "png", "jpeg", "lossy",
  ]),
  new Set([
    "deploy", "deployed", "deploys", "deployment", "region", "hosting", "cloud",
    "kubernetes", "ecs", "eks", "aws", "gcp", "azure", "fly", "vercel",
  ]),
  new Set(["retry", "retries", "backoff", "webhook", "webhooks", "timeout", "timeouts"]),
  new Set(["queue", "queues", "broker", "kafka", "rabbitmq", "sqs", "celery", "temporal", "nats"]),
  new Set(["auth", "authentication", "oauth", "oidc", "jwt", "sso", "mtls", "saml", "passkey"]),
  new Set(["test", "tests", "testing", "pytest", "vitest", "jest", "playwright", "cypress"]),
  new Set(["build", "runner", "ci", "pipeline", "buildkite", "circleci", "arm64"]),
];

function stemToken(tok: string): string {
  if (tok.length > 4 && tok.endsWith("ies")) {
    return `${tok.slice(0, -3)}y`;
  }
  if (tok.length > 4 && tok.endsWith("es") && !/(?:ses|xes|zes)$/.test(tok)) {
    return tok.slice(0, -1);
  }
  if (tok.length > 3 && tok.endsWith("s") && !tok.endsWith("ss")) {
    return tok.slice(0, -1);
  }
  return tok;
}

export function normalizeRetentionDays(days?: number): number {
  return typeof days === "number" && Number.isInteger(days) && days >= 1 && days <= 30 ? days : 30;
}

function normalizeScopePath(p: string | null | undefined): string | null {
  if (!p || typeof p !== "string") {
    return null;
  }
  const trimmed = p.trim();
  if (!trimmed) {
    return null;
  }
  return path.resolve(trimmed);
}

export function computeWorkspaceScopeKey(params: {
  workspaceDir?: string | null;
  workspaceMemoryPath?: string | null;
  activeProjectKeys?: readonly string[];
}): string {
  const wDir = normalizeScopePath(params.workspaceDir);
  const wMem = normalizeScopePath(params.workspaceMemoryPath);
  if (wDir === null && wMem === null) {
    return "";
  }
  const sortedProjects = [...normalizeActiveProjectKeys(params.activeProjectKeys)].sort();
  return createHash("sha256")
    .update(JSON.stringify(["workspace-v2", wDir, wMem, sortedProjects]))
    .digest("hex");
}

function tokenizeText(text: string): string[] {
  const matches = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const token of matches) {
    if (token.length >= 2 && !STOP_WORDS.has(token) && !seen.has(token)) {
      seen.add(token);
      terms.push(token);
    }
  }
  return terms;
}

function tokenizeQueryTerms(query: string): string[] {
  return tokenizeText(query);
}

function buildFtsMatchExpression(terms: string[]): string | null {
  if (terms.length === 0) {
    return null;
  }
  return terms
    .slice(0, 16)
    .map((term) => `"${term.replaceAll('"', '""')}"`)
    .join(" OR ");
}

export class ClaudeMemSqliteStore {
  private db: DatabaseSync;
  private closed = false;
  readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA busy_timeout = 1500;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initializeSchema();
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("openclaw-claude-mem: SQLite store is closed");
    }
  }

  private ensureColumn(table: string, column: string, ddl: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    }
  }

  private initializeSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS observations (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        workspace_scope_key TEXT NOT NULL DEFAULT '',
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

      CREATE INDEX IF NOT EXISTS idx_obs_agent_project
        ON observations(agent_id, project_key, quarantined, superseded_by);

      CREATE INDEX IF NOT EXISTS idx_obs_slot
        ON observations(agent_id, slot_key, superseded_by);

      CREATE INDEX IF NOT EXISTS idx_obs_session
        ON observations(agent_id, session_key, session_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS observations_fts USING fts5(
        id UNINDEXED,
        title,
        subject,
        text,
        tags,
        project_key,
        tokenize = 'unicode61'
      );

      CREATE TABLE IF NOT EXISTS session_summaries (
        session_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        workspace_scope_key TEXT NOT NULL DEFAULT '',
        session_key TEXT,
        project_key TEXT,
        summary TEXT NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0,
        drained_ms INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS quarantine_log (
        id TEXT PRIMARY KEY,
        observation_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        origin_class TEXT NOT NULL,
        network_tainted INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
    `);

    // Idempotent migration for pre-v015 databases missing workspace_scope_key
    this.ensureColumn("observations", "workspace_scope_key", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("session_summaries", "workspace_scope_key", "TEXT NOT NULL DEFAULT ''");

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_obs_workspace_scope
        ON observations(agent_id, workspace_scope_key, slot_key, superseded_by);
    `);
  }

  private isScopeExpired(params: {
    agentId: string;
    workspaceScopeKey: string;
    activeProjectKeys: readonly string[];
    strictProjectIsolation: boolean;
    retentionDays: number;
    nowMs: number;
  }): boolean {
    const cutoffMs = params.nowMs - params.retentionDays * 24 * 60 * 60 * 1000;
    const rows = this.db
      .prepare(
        `SELECT project_key, MAX(created_at) AS last_write
         FROM observations
         WHERE agent_id = ?
           AND workspace_scope_key = ?
           AND quarantined = 0
         GROUP BY COALESCE(project_key, '')`,
      )
      .all(params.agentId, params.workspaceScopeKey) as Array<{
      project_key: string | null;
      last_write: number;
    }>;

    if (rows.length === 0) {
      return false;
    }

    const matching =
      params.strictProjectIsolation && params.activeProjectKeys.length > 0
        ? rows.filter(
            (r) => projectKeysMatch(r.project_key, params.activeProjectKeys) !== "mismatch",
          )
        : rows;

    if (matching.length === 0) {
      return false;
    }
    const latestWrite = Math.max(...matching.map((r) => Number(r.last_write) || 0));
    return latestWrite < cutoffMs;
  }

  private computeScopeCommonTokens(params: {
    agentId: string;
    workspaceScopeKey: string;
    activeProjectKeys: readonly string[];
    workspaceDir?: string | null;
  }): Set<string> {
    const wsCommon = new Set<string>();
    for (const key of params.activeProjectKeys) {
      for (const tok of tokenizeText(key)) {
        if (!PROJECT_NOISE_TOKENS.has(tok)) {
          wsCommon.add(tok);
        }
      }
    }
    const normDir = normalizeScopePath(params.workspaceDir);
    if (normDir) {
      for (const tok of tokenizeText(path.basename(normDir))) {
        if (!PROJECT_NOISE_TOKENS.has(tok)) {
          wsCommon.add(tok);
        }
      }
    }

    const scopedRows = this.db
      .prepare(
        `SELECT title, text
         FROM observations
         WHERE agent_id = ?
           AND workspace_scope_key = ?
           AND quarantined = 0`,
      )
      .all(params.agentId, params.workspaceScopeKey) as Array<{ title: string | null; text: string }>;

    // Exclude only true workspace boilerplate appearing in >= 50% of records (for >= 12 records),
    // never stripping domain subjects that appear in a few revisions + related notes.
    if (scopedRows.length >= 12) {
      const docFreq = new Map<string, number>();
      for (const row of scopedRows) {
        const toks = new Set(tokenizeText(`${row.title ?? ""} ${row.text}`));
        for (const tok of toks) {
          docFreq.set(tok, (docFreq.get(tok) ?? 0) + 1);
        }
      }
      const threshold = Math.max(3, Math.floor(scopedRows.length / 2));
      for (const [tok, count] of docFreq.entries()) {
        if (count >= threshold) {
          wsCommon.add(tok);
        }
      }
    }

    return wsCommon;
  }

  store(input: StoreObservationInput): StoreObservationOutput {
    this.assertOpen();
    const agentId = normalizeAgentId(input.agentId);
    const now = input.createdAt ?? Date.now();
    const observedAt = input.observedAt ?? now;
    const scopeProjectKeys = input.activeProjectKeys
      ? normalizeActiveProjectKeys(input.activeProjectKeys)
      : input.projectKey
        ? normalizeActiveProjectKeys([input.projectKey])
        : [];
    const projectKey =
      input.activeProjectKeys && scopeProjectKeys.length > 0
        ? scopeProjectKeys.join(";")
        : normalizeProjectKey(input.projectKey ?? null);
    const workspaceScopeKey = computeWorkspaceScopeKey({
      workspaceDir: input.workspaceDir,
      workspaceMemoryPath: input.workspaceMemoryPath,
      activeProjectKeys: scopeProjectKeys,
    });
    const tags = [...(input.tags ?? [])];
    const quarantineUntrusted = input.quarantineUntrusted ?? true;

    const provenance = assessProvenance({
      text: input.text,
      attribution: input.attribution,
      tags,
      originClass: input.originClass,
      networkTainted: input.networkTainted,
      quarantineUntrusted,
    });

    const id = randomUUID();
    const slot = !provenance.quarantined
      ? extractSlot({
          text: input.text,
          title: input.title,
          subject: input.subject,
          kind: input.kind,
          projectKey,
        })
      : null;

    const supersededIds: string[] = [];

    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (
        !provenance.quarantined &&
        slot &&
        (provenance.originClass === "owner" || provenance.originClass === "agent")
      ) {
        const existingRows = this.db
          .prepare(
            `SELECT id, observed_at, origin_class FROM observations
             WHERE agent_id = ?
               AND workspace_scope_key = ?
               AND slot_key = ?
               AND quarantined = 0
               AND superseded_by IS NULL`,
          )
          .all(agentId, workspaceScopeKey, slot.slotKey) as Array<{
          id: string;
          observed_at: number;
          origin_class: MemoryOriginClass;
        }>;

        for (const existing of existingRows) {
          // Owner facts cannot be silently superseded by lower-trust agent inferences if older,
          // but a newer observation with equal or higher trust supersedes the stale one.
          const canSupersede =
            observedAt >= existing.observed_at &&
            !(
              existing.origin_class === "owner" &&
              provenance.originClass !== "owner" &&
              observedAt === existing.observed_at
            );
          if (canSupersede) {
            this.db
              .prepare(
                `UPDATE observations
                 SET superseded_by = ?, superseded_at = ?, revision = revision + 1
                 WHERE id = ?`,
              )
              .run(id, observedAt, existing.id);
            supersededIds.push(existing.id);
          }
        }
      }

      const importance = Math.max(
        0,
        Math.min(1, input.importance ?? (provenance.originClass === "owner" ? 0.85 : 0.7)),
      );
      const tagsJson = JSON.stringify(tags);

      this.db
        .prepare(
          `INSERT INTO observations (
            id, agent_id, workspace_scope_key, session_id, session_key, project_key, source, kind,
            title, subject, text, excerpt, tags, triggers, importance,
            origin_class, attribution, network_tainted, quarantined, quarantine_reason,
            slot_key, superseded_by, superseded_at, observed_at, created_at, revision
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, 1)`,
        )
        .run(
          id,
          agentId,
          workspaceScopeKey,
          input.sessionId ?? null,
          input.sessionKey ?? null,
          projectKey,
          input.source ?? "memory",
          input.kind ?? "fact",
          input.title ?? null,
          input.subject ?? null,
          input.text,
          input.excerpt ?? null,
          tagsJson,
          input.triggers ?? null,
          importance,
          provenance.originClass,
          input.attribution ?? null,
          provenance.networkTainted ? 1 : 0,
          provenance.quarantined ? 1 : 0,
          provenance.quarantineReason ?? null,
          slot?.slotKey ?? null,
          observedAt,
          now,
        );

      if (!provenance.quarantined) {
        this.db
          .prepare(
            `INSERT INTO observations_fts (id, title, subject, text, tags, project_key)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            input.title ?? "",
            input.subject ?? "",
            input.text,
            tags.join(" "),
            projectKey ?? "",
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO quarantine_log (id, observation_id, agent_id, reason, origin_class, network_tainted, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            randomUUID(),
            id,
            agentId,
            provenance.quarantineReason ?? "untrusted_origin",
            provenance.originClass,
            provenance.networkTainted ? 1 : 0,
            now,
          );
      }

      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    if (provenance.quarantined) {
      return {
        status: "quarantined",
        id,
        reason: provenance.quarantineReason ?? "untrusted_origin",
        quarantined: true,
      };
    }

    return {
      status: "stored",
      id,
      revision: 1,
      supersededIds,
      quarantined: false,
    };
  }

  search(input: SearchObservationsInput): { items: ScoredObservation[]; totalMatches: number } {
    this.assertOpen();
    const agentId = normalizeAgentId(input.agentId);
    const activeProjectKeys = normalizeActiveProjectKeys(input.activeProjectKeys);
    const strictProjectIsolation = input.strictProjectIsolation ?? true;
    const workspaceScopeKey = computeWorkspaceScopeKey({
      workspaceDir: input.workspaceDir,
      workspaceMemoryPath: input.workspaceMemoryPath,
      activeProjectKeys,
    });
    const nowMs = input.nowMs ?? Date.now();
    const retentionDays = normalizeRetentionDays(input.retentionDays);

    if (
      this.isScopeExpired({
        agentId,
        workspaceScopeKey,
        activeProjectKeys,
        strictProjectIsolation,
        retentionDays,
        nowMs,
      })
    ) {
      return { items: [], totalMatches: 0 };
    }

    const historical = isHistoricalQuery(input.query) || isPriorQuery(input.query);
    const queryTopic = detectTopic(input.query);
    const terms = tokenizeQueryTerms(input.query);
    const wsCommon = this.computeScopeCommonTokens({
      agentId,
      workspaceScopeKey,
      activeProjectKeys,
      workspaceDir: input.workspaceDir,
    });
    const qTopicToks = terms.filter((t) => !wsCommon.has(t));
    if (qTopicToks.length === 0 && !queryTopic) {
      return { items: [], totalMatches: 0 };
    }

    const ftsExpr = buildFtsMatchExpression(terms);
    const sources = input.sources && input.sources.length > 0 ? input.sources : ["memory", "sessions"];
    const sourcePlaceholders = sources.map(() => "?").join(", ");

    let rows: Array<ObservationRow & { bm25_rank?: number }>;

    if (ftsExpr) {
      const sql = `
        SELECT o.*, bm25(observations_fts, 1.5, 1.2, 1.0, 0.8, 0.6) AS bm25_rank
        FROM observations_fts f
        JOIN observations o ON o.id = f.id
        WHERE observations_fts MATCH ?
          AND o.agent_id = ?
          AND o.workspace_scope_key = ?
          AND o.source IN (${sourcePlaceholders})
          ${input.includeQuarantined ? "" : "AND o.quarantined = 0 AND o.origin_class != 'untrusted'"}
          ${historical ? "" : "AND o.superseded_by IS NULL"}
          ${input.conversationScope ? "AND o.session_key = ? AND o.session_id = ?" : ""}
        LIMIT 200
      `;
      const params: Array<string | number> = [ftsExpr, agentId, workspaceScopeKey, ...sources];
      if (input.conversationScope) {
        params.push(input.conversationScope.sessionKey, input.conversationScope.sessionId);
      }
      rows = this.db.prepare(sql).all(...params) as Array<ObservationRow & { bm25_rank?: number }>;
    } else {
      rows = [];
    }

    // Supplement with topic-slot matches for semantic paraphrases in active scope
    if (queryTopic && rows.length < input.maxResults) {
      const existingIds = new Set(rows.map((r) => r.id));
      const topicSql = `
        SELECT o.*
        FROM observations o
        WHERE o.agent_id = ?
          AND o.workspace_scope_key = ?
          AND o.source IN (${sourcePlaceholders})
          AND o.slot_key LIKE ?
          ${input.includeQuarantined ? "" : "AND o.quarantined = 0 AND o.origin_class != 'untrusted'"}
          ${historical ? "" : "AND o.superseded_by IS NULL"}
          ${input.conversationScope ? "AND o.session_key = ? AND o.session_id = ?" : ""}
        ORDER BY o.observed_at DESC
        LIMIT 50
      `;
      const params: Array<string | number> = [
        agentId,
        workspaceScopeKey,
        ...sources,
        `%::${queryTopic}::%`,
      ];
      if (input.conversationScope) {
        params.push(input.conversationScope.sessionKey, input.conversationScope.sessionId);
      }
      const topicRows = this.db.prepare(topicSql).all(...params) as ObservationRow[];
      for (const tr of topicRows) {
        if (!existingIds.has(tr.id)) {
          rows.push({ ...tr, bm25_rank: -0.5 });
          existingIds.add(tr.id);
        }
      }
    }

    // Supplement with concept-cluster paraphrase scan when FTS + slot returned fewer than maxResults
    if (rows.length < input.maxResults && qTopicToks.length > 0) {
      const existingIds = new Set(rows.map((r) => r.id));
      const qClusters = CONCEPT_CLUSTERS.filter((cluster) =>
        qTopicToks.some((qt) => cluster.has(qt) || cluster.has(stemToken(qt))),
      );
      if (qClusters.length > 0) {
        const scanSql = `
          SELECT o.*
          FROM observations o
          WHERE o.agent_id = ?
            AND o.workspace_scope_key = ?
            AND o.source IN (${sourcePlaceholders})
            ${input.includeQuarantined ? "" : "AND o.quarantined = 0 AND o.origin_class != 'untrusted'"}
            ${historical ? "" : "AND o.superseded_by IS NULL"}
            ${input.conversationScope ? "AND o.session_key = ? AND o.session_id = ?" : ""}
          ORDER BY o.observed_at DESC
          LIMIT 200
        `;
        const params: Array<string | number> = [agentId, workspaceScopeKey, ...sources];
        if (input.conversationScope) {
          params.push(input.conversationScope.sessionKey, input.conversationScope.sessionId);
        }
        const scanRows = this.db.prepare(scanSql).all(...params) as ObservationRow[];
        for (const sr of scanRows) {
          if (existingIds.has(sr.id)) {
            continue;
          }
          const rToks = tokenizeText(`${sr.title ?? ""} ${sr.subject ?? ""} ${sr.text} ${sr.tags}`);
          const hitsCluster = qClusters.some((cluster) =>
            rToks.some((rt) => cluster.has(rt) || cluster.has(stemToken(rt))),
          );
          if (hitsCluster) {
            rows.push({ ...sr, bm25_rank: -0.35 });
            existingIds.add(sr.id);
          }
        }
      }
    }

    const qTopicStems = qTopicToks.map(stemToken);
    const scored: ScoredObservation[] = [];

    for (const row of rows) {
      const matchKind = projectKeysMatch(row.project_key, activeProjectKeys);
      if (strictProjectIsolation && activeProjectKeys.length > 0 && matchKind === "mismatch") {
        continue;
      }

      const rawBm25 = typeof row.bm25_rank === "number" ? Math.abs(row.bm25_rank) : 0.25;
      const bm25Norm = rawBm25 / (1 + rawBm25);

      const haystack = `${row.title ?? ""} ${row.subject ?? ""} ${row.text} ${row.tags}`.toLowerCase();
      const rowTokens = tokenizeText(haystack);
      const rowTokenSet = new Set(rowTokens);
      const rowStemSet = new Set(rowTokens.map(stemToken));

      let topicOv = 0;
      for (let i = 0; i < qTopicToks.length; i++) {
        const qt = qTopicToks[i]!;
        const qs = qTopicStems[i]!;
        if (rowTokenSet.has(qt) || rowStemSet.has(qs) || haystack.includes(qt)) {
          topicOv++;
        }
      }

      const topicMatch = Boolean(
        queryTopic && row.slot_key && row.slot_key.includes(`::${queryTopic}::`),
      );
      const conceptMatch = CONCEPT_CLUSTERS.some(
        (cluster) =>
          qTopicToks.some((qt) => cluster.has(qt) || cluster.has(stemToken(qt))) &&
          rowTokens.some((rt) => cluster.has(rt) || cluster.has(stemToken(rt))),
      );

      // Round 4 abstention floor: reject unmatching chatter/noise that slipped through OR-FTS
      if (topicOv === 0 && !topicMatch && !conceptMatch) {
        continue;
      }

      const coverage =
        qTopicToks.length > 0
          ? Math.min(1, Math.max(topicOv / qTopicToks.length, conceptMatch ? 0.68 : 0))
          : topicMatch
            ? 0.72
            : 0.5;

      const projectBoost =
        activeProjectKeys.length > 0
          ? matchKind === "exact"
            ? 1.25
            : matchKind === "global"
              ? 1.0
              : 0.5
          : 1.0;

      const topicBoost = topicMatch ? 1.2 : 1.0;
      const trustBoost = row.origin_class === "owner" ? 1.12 : row.origin_class === "agent" ? 1.0 : 0.85;
      const ageDays = Math.max(0, (nowMs - row.observed_at) / (24 * 60 * 60 * 1000));
      const recencyFactor = historical ? 1.0 : 0.85 + 0.15 * Math.exp(-(Math.LN2 / 60) * ageDays);
      const historicalBoost = historical ? (row.superseded_by !== null ? 1.65 : 0.85) : 1.0;

      const baseScore = 0.55 * bm25Norm + 0.35 * coverage + 0.1 * row.importance;
      const rawScore =
        baseScore * projectBoost * topicBoost * trustBoost * recencyFactor * historicalBoost;
      const finalScore = Math.min(1, rawScore);

      if (input.minScore !== undefined && finalScore < input.minScore) {
        continue;
      }

      scored.push({
        row,
        score: Number(finalScore.toFixed(6)),
        superseded: row.superseded_by !== null,
      });
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.row.observed_at - a.row.observed_at;
    });

    // Round 4 2-step prior-decision chain disambiguation across ranked candidates
    if (scored.length > 0) {
      const qTopicSet = new Set(qTopicToks);
      const qStemSet = new Set(qTopicStems);

      for (const candItem of scored) {
        const candRow = candItem.row;
        const extractedSubj = extractSubject(candRow.text);
        const slotTopicPart = candRow.slot_key ? candRow.slot_key.split("::")[1] ?? "" : "";
        const subjTokens = tokenizeText(
          [extractedSubj ?? "", candRow.subject ?? "", slotTopicPart].join(" "),
        );
        const subjMatchesQuery =
          (queryTopic !== null && slotTopicPart === queryTopic) ||
          subjTokens.some((t) => qTopicSet.has(t) || qStemSet.has(stemToken(t))) ||
          CONCEPT_CLUSTERS.some(
            (cluster) =>
              subjTokens.some((st) => cluster.has(st) || cluster.has(stemToken(st))) &&
              qTopicToks.some((qt) => cluster.has(qt) || cluster.has(stemToken(qt))),
          );

        if (!subjMatchesQuery || (!candRow.slot_key && !extractedSubj)) {
          continue;
        }

        const byId = new Map<string, ObservationRow>();
        if (candRow.slot_key) {
          const chainSql = `
            SELECT * FROM observations
            WHERE agent_id = ?
              AND workspace_scope_key = ?
              AND slot_key = ?
              AND source IN (${sourcePlaceholders})
              ${input.includeQuarantined ? "" : "AND quarantined = 0 AND origin_class != 'untrusted'"}
              ${input.conversationScope ? "AND session_key = ? AND session_id = ?" : ""}
            ORDER BY observed_at ASC, created_at ASC, rowid ASC
          `;
          const params: Array<string | number> = [
            agentId,
            workspaceScopeKey,
            candRow.slot_key,
            ...sources,
          ];
          if (input.conversationScope) {
            params.push(input.conversationScope.sessionKey, input.conversationScope.sessionId);
          }
          for (const row of this.db.prepare(chainSql).all(...params) as ObservationRow[]) {
            byId.set(row.id, row);
          }
        }
        if (extractedSubj) {
          const allScopedSql = `
            SELECT * FROM observations
            WHERE agent_id = ?
              AND workspace_scope_key = ?
              AND source IN (${sourcePlaceholders})
              ${input.includeQuarantined ? "" : "AND quarantined = 0 AND origin_class != 'untrusted'"}
              ${input.conversationScope ? "AND session_key = ? AND session_id = ?" : ""}
            ORDER BY observed_at ASC, created_at ASC, rowid ASC
          `;
          const params: Array<string | number> = [agentId, workspaceScopeKey, ...sources];
          if (input.conversationScope) {
            params.push(input.conversationScope.sessionKey, input.conversationScope.sessionId);
          }
          const candidates = this.db.prepare(allScopedSql).all(...params) as ObservationRow[];
          for (const c of candidates) {
            if (extractSubject(c.text) === extractedSubj) {
              byId.set(c.id, c);
            }
          }
        }
        let chain = [...byId.values()].sort(
          (a, b) => a.observed_at - b.observed_at || a.created_at - b.created_at,
        );

        if (strictProjectIsolation && activeProjectKeys.length > 0) {
          chain = chain.filter(
            (c) => projectKeysMatch(c.project_key, activeProjectKeys) !== "mismatch",
          );
        }

        // Deduplicate consecutive identical texts so repeated notes never emit duplicate pairs
        const dedupChain: ObservationRow[] = [];
        for (const item of chain) {
          if (
            dedupChain.length === 0 ||
            dedupChain[dedupChain.length - 1]!.text.trim() !== item.text.trim()
          ) {
            dedupChain.push(item);
          }
        }

        if (dedupChain.length >= 2) {
          const selected = selectPriorChainPair(dedupChain, input.query);
          const chainItems: ScoredObservation[] = selected.map((row) => ({
            row,
            score: candItem.score,
            superseded: row.superseded_by !== null,
          }));
          const offset = Math.max(0, input.offset ?? 0);
          return {
            items: chainItems.slice(offset, offset + input.maxResults),
            totalMatches: chainItems.length,
          };
        }
      }
    }

    const offset = Math.max(0, input.offset ?? 0);
    return {
      items: scored.slice(offset, offset + input.maxResults),
      totalMatches: scored.length,
    };
  }

  candidates(params: {
    agentId: string;
    kind: "trigger" | "project";
    limit: number;
    activeProjectKeys?: readonly string[];
    conversationScope?: { sessionKey: string; sessionId: string };
    workspaceDir?: string | null;
    workspaceMemoryPath?: string | null;
    retentionDays?: number;
    nowMs?: number;
  }): ObservationRow[] {
    this.assertOpen();
    const agentId = normalizeAgentId(params.agentId);
    const activeProjectKeys = normalizeActiveProjectKeys(params.activeProjectKeys);
    const workspaceScopeKey = computeWorkspaceScopeKey({
      workspaceDir: params.workspaceDir,
      workspaceMemoryPath: params.workspaceMemoryPath,
      activeProjectKeys,
    });
    const retentionDays = normalizeRetentionDays(params.retentionDays);
    const nowMs = params.nowMs ?? Date.now();

    if (
      this.isScopeExpired({
        agentId,
        workspaceScopeKey,
        activeProjectKeys,
        strictProjectIsolation: true,
        retentionDays,
        nowMs,
      })
    ) {
      return [];
    }

    const sql = `
      SELECT * FROM observations
      WHERE agent_id = ?
        AND workspace_scope_key = ?
        AND quarantined = 0
        AND origin_class != 'untrusted'
        AND superseded_by IS NULL
        ${params.kind === "trigger" ? "AND triggers IS NOT NULL AND triggers != ''" : ""}
        ${params.conversationScope ? "AND session_key = ? AND session_id = ?" : ""}
      ORDER BY importance DESC, observed_at DESC
      LIMIT 100
    `;
    const sqlParams: Array<string | number> = [agentId, workspaceScopeKey];
    if (params.conversationScope) {
      sqlParams.push(params.conversationScope.sessionKey, params.conversationScope.sessionId);
    }
    const rows = this.db.prepare(sql).all(...sqlParams) as ObservationRow[];

    const filtered = rows.filter((row) => {
      if (params.kind === "project" && activeProjectKeys.length > 0) {
        return projectKeysMatch(row.project_key, activeProjectKeys) === "exact";
      }
      if (activeProjectKeys.length > 0) {
        return projectKeysMatch(row.project_key, activeProjectKeys) !== "mismatch";
      }
      return true;
    });

    return filtered.slice(0, params.limit);
  }

  getById(params: {
    agentId: string;
    id: string;
    conversationScope?: { sessionKey: string; sessionId: string };
    includeQuarantined?: boolean;
  }): ObservationRow | null {
    this.assertOpen();
    const agentId = normalizeAgentId(params.agentId);
    const sql = `
      SELECT * FROM observations
      WHERE id = ?
        AND agent_id = ?
        ${params.includeQuarantined ? "" : "AND quarantined = 0 AND origin_class != 'untrusted'"}
        ${params.conversationScope ? "AND session_key = ? AND session_id = ?" : ""}
      LIMIT 1
    `;
    const sqlParams: Array<string> = [params.id, agentId];
    if (params.conversationScope) {
      sqlParams.push(params.conversationScope.sessionKey, params.conversationScope.sessionId);
    }
    const row = this.db.prepare(sql).get(...sqlParams) as ObservationRow | undefined;
    return row ?? null;
  }

  forget(agentId: string, id: string): boolean {
    this.assertOpen();
    const normalized = normalizeAgentId(agentId);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const deleted = this.db
        .prepare("DELETE FROM observations WHERE id = ? AND agent_id = ?")
        .run(id, normalized);
      this.db.prepare("DELETE FROM observations_fts WHERE id = ?").run(id);
      this.db.exec("COMMIT");
      return Number(deleted.changes) > 0;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  recordSessionSummary(params: {
    sessionId: string;
    agentId: string;
    sessionKey?: string;
    projectKey?: string | null;
    workspaceDir?: string | null;
    workspaceMemoryPath?: string | null;
    activeProjectKeys?: readonly string[];
    summary: string;
    messageCount: number;
    drainedMs: number;
  }): void {
    this.assertOpen();
    const projectKey = normalizeProjectKey(params.projectKey ?? null);
    const scopeProjectKeys = params.activeProjectKeys
      ? normalizeActiveProjectKeys(params.activeProjectKeys)
      : projectKey
        ? projectKey.split(";").filter(Boolean)
        : [];
    const workspaceScopeKey = computeWorkspaceScopeKey({
      workspaceDir: params.workspaceDir,
      workspaceMemoryPath: params.workspaceMemoryPath,
      activeProjectKeys: scopeProjectKeys,
    });
    this.db
      .prepare(
        `INSERT OR REPLACE INTO session_summaries
          (session_id, agent_id, workspace_scope_key, session_key, project_key, summary, message_count, drained_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.sessionId,
        normalizeAgentId(params.agentId),
        workspaceScopeKey,
        params.sessionKey ?? null,
        projectKey,
        params.summary,
        params.messageCount,
        params.drainedMs,
        Date.now(),
      );
  }

  statusSummary(agentId?: string, retentionDays?: number): StatusSummary {
    this.assertOpen();
    const resolvedRetention = normalizeRetentionDays(retentionDays);
    const normalized = agentId ? normalizeAgentId(agentId) : null;
    const whereClause = normalized ? "WHERE agent_id = ?" : "";
    const params = normalized ? [normalized] : [];

    const active = this.db
      .prepare(
        `SELECT COUNT(*) as c FROM observations ${
          normalized ? "WHERE agent_id = ? AND" : "WHERE"
        } quarantined = 0 AND superseded_by IS NULL`,
      )
      .get(...params) as { c: number };
    const superseded = this.db
      .prepare(
        `SELECT COUNT(*) as c FROM observations ${
          normalized ? "WHERE agent_id = ? AND" : "WHERE"
        } quarantined = 0 AND superseded_by IS NOT NULL`,
      )
      .get(...params) as { c: number };
    const quarantined = this.db
      .prepare(
        `SELECT COUNT(*) as c FROM observations ${
          normalized ? "WHERE agent_id = ? AND" : "WHERE"
        } quarantined = 1`,
      )
      .get(...params) as { c: number };
    const scopes = this.db
      .prepare(
        `SELECT COUNT(*) as c FROM (
           SELECT DISTINCT agent_id, workspace_scope_key, COALESCE(project_key, '')
           FROM observations
           ${normalized ? "WHERE agent_id = ? AND quarantined = 0" : "WHERE quarantined = 0"}
         )`,
      )
      .get(...params) as { c: number };
    const summaries = this.db
      .prepare(`SELECT COUNT(*) as c FROM session_summaries ${whereClause}`)
      .get(...params) as { c: number };

    const activeObservations = Number(active.c);
    const supersededObservations = Number(superseded.c);
    const quarantinedObservations = Number(quarantined.c);

    return {
      scopes: Number(scopes.c),
      observations: activeObservations + supersededObservations,
      activeObservations,
      supersededObservations,
      quarantinedObservations,
      sessionSummaries: Number(summaries.c),
      retentionDays: resolvedRetention,
    };
  }

  clearAll(params: { agentId?: string; confirm: boolean }): {
    clearedObservations: number;
    clearedSummaries: number;
  } {
    this.assertOpen();
    if (params.confirm !== true) {
      throw new Error(
        "Review status first. Clearing all scopes requires confirm: true (--all-scopes --confirm).",
      );
    }

    const normalized = params.agentId ? normalizeAgentId(params.agentId) : null;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      let clearedObs = 0;
      let clearedSum = 0;
      if (normalized) {
        this.db
          .prepare(
            "DELETE FROM observations_fts WHERE id IN (SELECT id FROM observations WHERE agent_id = ?)",
          )
          .run(normalized);
        clearedObs = Number(
          this.db.prepare("DELETE FROM observations WHERE agent_id = ?").run(normalized).changes,
        );
        clearedSum = Number(
          this.db.prepare("DELETE FROM session_summaries WHERE agent_id = ?").run(normalized)
            .changes,
        );
        this.db.prepare("DELETE FROM quarantine_log WHERE agent_id = ?").run(normalized);
      } else {
        this.db.exec("DELETE FROM observations_fts");
        clearedObs = Number(this.db.prepare("DELETE FROM observations").run().changes);
        clearedSum = Number(this.db.prepare("DELETE FROM session_summaries").run().changes);
        this.db.exec("DELETE FROM quarantine_log");
      }
      this.db.exec("COMMIT");
      return { clearedObservations: clearedObs, clearedSummaries: clearedSum };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  stats(agentId: string): {
    activeObservations: number;
    supersededObservations: number;
    quarantinedObservations: number;
    sessionSummaries: number;
  } {
    this.assertOpen();
    const normalized = normalizeAgentId(agentId);
    const active = this.db
      .prepare(
        "SELECT COUNT(*) as c FROM observations WHERE agent_id = ? AND quarantined = 0 AND superseded_by IS NULL",
      )
      .get(normalized) as { c: number };
    const superseded = this.db
      .prepare(
        "SELECT COUNT(*) as c FROM observations WHERE agent_id = ? AND quarantined = 0 AND superseded_by IS NOT NULL",
      )
      .get(normalized) as { c: number };
    const quarantined = this.db
      .prepare("SELECT COUNT(*) as c FROM observations WHERE agent_id = ? AND quarantined = 1")
      .get(normalized) as { c: number };
    const summaries = this.db
      .prepare("SELECT COUNT(*) as c FROM session_summaries WHERE agent_id = ?")
      .get(normalized) as { c: number };

    return {
      activeObservations: Number(active.c),
      supersededObservations: Number(superseded.c),
      quarantinedObservations: Number(quarantined.c),
      sessionSummaries: Number(summaries.c),
    };
  }

  isOpen(): boolean {
    return !this.closed;
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    try {
      this.db.exec("PRAGMA optimize;");
    } catch {
      // Ignore optimize errors during shutdown
    }
    this.db.close();
  }
}
