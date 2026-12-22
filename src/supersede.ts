export type ExtractedSlot = {
  slotKey: string;
  topic: string;
  subject: string;
};

const TOPIC_KEYWORDS: ReadonlyArray<readonly [string, RegExp]> = [
  ["database", /\b(database|datastore|postgres(?:ql)?|mysql|sqlite|cockroachdb|dynamodb|mongodb|mariadb|relational storage|primary db)\b/i],
  ["hosting", /\b(hosting|cloud provider|deployed? (?:to|on)|deploy(?:ment)? target|kubernetes|aws|gcp|azure|fly\.io|vercel|cloudflare|ecs|eks|render)\b/i],
  ["auth", /\b(auth(?:entication)?|oauth|oidc|jwt|session cookie|clerk|auth0|supabase auth|passkey|sso|saml)\b/i],
  ["queue", /\b(queue|message broker|kafka|rabbitmq|sqs|nats|bullmq|redis streams|celery|temporal)\b/i],
  ["cache", /\b(cache|caching|redis|memcached|valkey|dragonfly)\b/i],
  ["language", /\b((?:programming|backend|frontend|coding|primary)\s+language|written in|runtime|typescript|python|rust|go|golang|java|node\.?js|bun|deno)\b/i],
  ["testing", /\b(test(?:ing)? framework|vitest|jest|pytest|playwright|mocha|cypress|unit tests?)\b/i],
  ["monitoring", /\b(monitoring|observability|telemetry|datadog|prometheus|grafana|sentry|otel|opentelemetry)\b/i],
  ["rate_limit", /\b(rate limit(?:ing)?|throttl(?:e|ing)|requests? per (?:second|minute)|rpm|rps|quota)\b/i],
  ["release", /\b(release (?:day|schedule|cadence)|deploy(?:ment)? (?:day|window)|ships? on|shipping cadence)\b/i],
  ["style", /\b(response style|reply style|concise|bullet points?|verbose|prose|markdown tables?|tone|formatting preference|prefer(?:s)? (?:short|brief|detailed|bullet|plain))\b/i],
  ["ownership", /\b(owner|maintainer|tech lead|on-?call|dri|responsible for)\b/i],
  ["model", /\b(llm|embedding model|inference model|claude|gpt|gemini|llama|qwen|mistral|vector model)\b/i],
  ["ci", /\b(ci\/cd|github actions|buildkite|circleci|gitlab ci|pipeline)\b/i],
];

const HISTORICAL_QUERY_RE =
  /\b(before|previous(?:ly)?|prior|prior to|earlier|former(?:ly)?|originally|first|used to|history|timeline|sequence|reverting|when did|switched from|migrated from|replaced|deprecated|old(?:er)?|in (?:january|february|march|april|may|june|july|august|september|october|november|december)|last (?:month|quarter|year))\b/i;

const PRIOR_QUERY_RE =
  /\b(previous|previously|prior|before|earlier|former|formerly|replaced|original|originally|first|history|timeline|sequence|reverting)\b/i;

// Round 4 subject/value revision patterns supporting dotted versions (3.13, 1.12, 0.8)
export const REV_PATTERNS: readonly RegExp[] = [
  /^(?:our|the|my)\s+(?<subj>[a-z0-9][a-z0-9 _.-]{1,60}?)\s+is\s+(?:now\s+)?(?<val>.+?)\.?$/i,
  /^for\s+(?<subj>[a-z0-9][a-z0-9 _.-]{1,60}?),\s+we\s+(?:chose|switched to|migrated to|picked|selected|use|moved to|went with|standardized on)\s+(?<val>.+?)\.?$/i,
  /^(?<subj>[a-z0-9][a-z0-9 _.-]{1,60}?)\s+(?:now uses|was changed to|has changed to|switched to|has switched to|migrated to|has migrated to|is now set to|was set to|moved to)\s+(?<val>.+?)\.?$/i,
];

const BEFORE_ANCHOR_RE =
  /\b(?:before|reverting to)\s+(?:(?:switching|migrating|moving|changing|updating)\s+to\s+)?([a-z0-9._-]+)/i;

const GENERIC_ANCHORS = new Set([
  "that",
  "this",
  "the",
  "latest",
  "last",
  "recent",
  "current",
  "switching",
  "migrating",
  "moving",
  "changing",
  "updating",
  "reverting",
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function anchorMatchesText(anchor: string, text: string): boolean {
  const pat = new RegExp(
    `(?<![a-z0-9_-])(?<!\\d\\.)${escapeRegExp(anchor)}(?![a-z0-9_-])(?!\\.[a-z0-9])`,
    "i",
  );
  return pat.test(text);
}

export function isHistoricalQuery(query: string): boolean {
  return HISTORICAL_QUERY_RE.test(query);
}

export function isPriorQuery(query: string): boolean {
  return PRIOR_QUERY_RE.test(query) || HISTORICAL_QUERY_RE.test(query);
}

export function extractSubject(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }
  for (const pat of REV_PATTERNS) {
    const match = pat.exec(trimmed);
    if (match?.groups?.subj) {
      const normalized = match.groups.subj
        .trim()
        .toLowerCase()
        .replace(/^(?:the|our|my)\s+/, "")
        .replace(/\s+/g, " ");
      if (normalized) {
        return normalized;
      }
    }
  }
  return null;
}

export function selectPriorChainPair<T extends { text: string }>(
  chain: readonly T[],
  query: string,
): T[] {
  if (chain.length === 0) {
    return [];
  }
  if (!isPriorQuery(query)) {
    return chain.slice(-1);
  }
  const match = BEFORE_ANCHOR_RE.exec(query.toLowerCase());
  if (match?.[1]) {
    const anchor = match[1].replace(/[?.!,]+$/, "");
    if (anchor && !GENERIC_ANCHORS.has(anchor)) {
      for (let idx = chain.length - 1; idx >= 1; idx--) {
        if (anchorMatchesText(anchor, chain[idx]!.text)) {
          return [chain[idx - 1]!, chain[idx]!];
        }
      }
      // Explicit value anchor matched only chain[0] or nothing: no prior revision exists.
      return [];
    }
  }
  return chain.slice(-2);
}

export function detectTopic(text: string): string | null {
  for (const [topic, pattern] of TOPIC_KEYWORDS) {
    if (pattern.test(text)) {
      return topic;
    }
  }
  return null;
}

export function extractSlot(params: {
  text: string;
  title?: string;
  subject?: string;
  kind?: string;
  projectKey?: string | null;
}): ExtractedSlot | null {
  const combined = [params.title, params.subject, params.text].filter(Boolean).join(" ");
  const topic = detectTopic(combined);
  if (!topic) {
    if (params.subject && params.kind) {
      const normalizedSubject = params.subject.trim().toLowerCase().replace(/[^a-z0-9/_-]+/g, "-");
      const scope = params.projectKey ?? "global";
      return {
        slotKey: `${scope}::${params.kind.toLowerCase()}::${normalizedSubject}`,
        topic: params.kind.toLowerCase(),
        subject: normalizedSubject,
      };
    }
    const revSubject = extractSubject(params.text);
    if (revSubject) {
      const normalizedSubject = revSubject.replace(/[^a-z0-9/_.-]+/g, "-");
      const scope = params.projectKey ?? "global";
      return {
        slotKey: `${scope}::subject::${normalizedSubject}`,
        topic: "subject",
        subject: normalizedSubject,
      };
    }
    return null;
  }

  const normalizedSubject = params.subject
    ? params.subject.trim().toLowerCase().replace(/[^a-z0-9/_-]+/g, "-")
    : topic === "style"
      ? "user-preference"
      : "default";

  const scope = topic === "style" ? "global" : (params.projectKey ?? "global");
  return {
    slotKey: `${scope}::${topic}::${normalizedSubject}`,
    topic,
    subject: normalizedSubject,
  };
}
