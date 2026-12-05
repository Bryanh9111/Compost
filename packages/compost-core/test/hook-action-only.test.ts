import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { applyMigrations } from "../src/schema/migrator";
import { upsertPolicies } from "../src/policies/registry";
import { appendToOutbox, drainOne, type OutboxEvent } from "../src/ledger/outbox";

// Claude Code hook events feed action_log only. Every tool call becomes one
// event, so extracting facts and embeddings from them would flood retrieval
// with tool output and starve the ingest queue for other adapters.

function shimEvent(toolUseId: string): OutboxEvent {
  return {
    adapter: "compost-adapter-claude-code",
    source_id: "claude-code:s1:/workspace/Compost",
    source_kind: "claude-code",
    source_uri: "claude-code:///workspace/Compost",
    idempotency_key: `shim-${toolUseId}`,
    trust_tier: "first_party",
    transform_policy: "tp-2026-04",
    payload: JSON.stringify({
      session_id: "s1",
      cwd: "/workspace/Compost",
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command: "bun test" },
      tool_response: { stdout: "ok", stderr: "" },
      tool_use_id: toolUseId,
      metadata: { hook_event: "post-tool-use" },
    }),
  };
}

function cliHookEvent(): OutboxEvent {
  return {
    adapter: "claude-code",
    source_id: "claude-code:post-tool-use",
    source_kind: "claude-code",
    source_uri: "claude-code://post-tool-use",
    idempotency_key: "cli-hook-1",
    trust_tier: "first_party",
    transform_policy: "tp-2026-04",
    payload: JSON.stringify({
      content: JSON.stringify({ session_id: "s2", hook_event_name: "PostToolUse", tool_name: "Read" }),
      mime_type: "application/json",
      occurred_at: "2026-12-05T10:00:00.000Z",
      metadata: { hook_event: "post-tool-use" },
    }),
  };
}

function noteEvent(adapter: string, metadata?: Record<string, unknown>): OutboxEvent {
  return {
    adapter,
    source_id: `${adapter}:note`,
    source_kind: "claude-code",
    source_uri: `${adapter}://note`,
    idempotency_key: `${adapter}-note`,
    trust_tier: "first_party",
    transform_policy: "tp-2026-04",
    payload: JSON.stringify({
      content: "Daemon status verified through launchd.",
      mime_type: "text/plain",
      occurred_at: "2026-12-05T10:00:00.000Z",
      ...(metadata ? { metadata } : {}),
    }),
  };
}

describe("drain: Claude Code hook events are action-only", () => {
  let db: Database;
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "compost-hook-action-only-"));
    db = new Database(join(tmpDir, "ledger.db"));
    applyMigrations(db);
    upsertPolicies(db);
  });

  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function drained(event: OutboxEvent): { queued: number; actions: number } {
    appendToOutbox(db, event);
    const result = drainOne(db);
    expect(result).toBeTruthy();
    const observeId = result!.observe_id;
    const count = (sql: string) => (db.query(sql).get(observeId) as { c: number }).c;
    expect(count("SELECT COUNT(*) AS c FROM observations WHERE observe_id = ?")).toBe(1);
    return {
      queued: count("SELECT COUNT(*) AS c FROM ingest_queue WHERE observe_id = ?"),
      actions: count("SELECT COUNT(*) AS c FROM action_log WHERE source_observe_id = ?"),
    };
  }

  test("a hook shim event is recorded as an action and not queued for extraction", () => {
    expect(drained(shimEvent("toolu_1"))).toEqual({ queued: 0, actions: 1 });
  });

  test("a `compost hook` CLI event is recorded as an action and not queued", () => {
    expect(drained(cliHookEvent())).toEqual({ queued: 0, actions: 1 });
  });

  test("a manual claude-code observation without a hook event is still queued", () => {
    expect(drained(noteEvent("claude-code")).queued).toBe(1);
  });

  test("another adapter's hook event is still queued", () => {
    expect(drained(noteEvent("compost-adapter-codex", { hook_event: "notify" })).queued).toBe(1);
  });
});
