# openclaw-claude-mem

External OpenClaw memory slot plugin backed by local [Claude-Mem](https://github.com/thedotmack/claude-mem)-compatible SQLite FTS5 storage (`node:sqlite`, zero runtime dependencies, no `npx` spawning).

## Features

- Implements OpenClaw's `MemoryProviderHandle` (`search`, `get`, `health`, `candidates`, `store`, `refresh`, `close`) via `api.registerMemoryCapability`.
- **Git `projectKey` & workspace-directory isolation**: Normalizes SSH/HTTPS/`git:` remotes identically to OpenClaw (`github.com/owner/repo`) and binds scope keys to the host-supplied `workspaceDir` and `workspaceMemoryPath` alongside sorted `activeProjectKeys` so sibling directories cannot read or supersede each other's decisions. Hosts that omit both workspace paths stay isolated from directory-bound scopes.
- **Provenance & trust boundaries**: Classifies `owner`, `agent`, `system`, and `untrusted` origins; automatically quarantines network-tainted, prompt-injection, and leaked-secret payloads into `quarantine_log`.
- **`MemoryAudience` scoping**: Enforces `owner-private`, `conversation` `(sessionKey, sessionId)`, `operator`, and `host` read boundaries plus `assertCurrent()` / `AbortSignal` leases.
- **Hybrid OR-keyword recall & 2-step prior-decision chains**: Suppresses stale superseded facts from default recall while returning the 2-step transition pair (`[prior, successor]`, including `"before <anchor>"` resolution) for historical queries and abstaining cleanly on absent topics.
- **Retention & local history controls**: Supports configurable `retentionDays` (1–30, default 30) inactivity expiry plus CLI administration (`openclaw openclaw-claude-mem status` and `openclaw openclaw-claude-mem clear --all-scopes --confirm`). Note that ongoing chats may still replay earlier recalled notes in prompt history until you start a fresh chat.
- **Bounded `session_end` drain**: Honors OpenClaw's 2-second drain budget (`sessionEndDrainBudgetMs <= 2000`).

## Install

```bash
openclaw plugins install clawhub:openclaw-claude-mem
```

Enable it as the exclusive memory slot in `~/.openclaw/openclaw.json`:

```json
{
  "plugins": {
    "slots": {
      "memory": "openclaw-claude-mem"
    }
  }
}
```

To roll back to OpenClaw's built-in memory at any time, remove `plugins.slots.memory` or set it back to `"memory-core"`.
