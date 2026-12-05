import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { applyMigrations } from "../../compost-core/src/schema/migrator";
import { upsertPolicies } from "../../compost-core/src/policies/registry";
import { appendToOutbox, drainOne } from "../../compost-core/src/ledger/outbox";
import { runCli } from "./run-cli";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "compost-failures-cmd-"));
  const db = new Database(join(dir, "ledger.db"));
  applyMigrations(db);
  upsertPolicies(db);
  appendToOutbox(db, {
    adapter: "compost-adapter-claude-code",
    source_id: "claude-code:s1:/tmp/proj",
    source_kind: "claude-code",
    source_uri: "claude-code:///tmp/proj",
    idempotency_key: "failures-cmd-1",
    trust_tier: "first_party",
    transform_policy: "tp-2026-04",
    payload: JSON.stringify({
      session_id: "s1",
      cwd: "/tmp/proj",
      hook_event_name: "PostToolUseFailure",
      tool_name: "Edit",
      tool_input: { file_path: "/tmp/proj/a.ts" },
      tool_use_id: "toolu_1",
      error: "<tool_use_error>String to replace not found in file.</tool_use_error>",
      metadata: { hook_event: "post-tool-use-failure" },
    }),
  });
  drainOne(db);
  db.close();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("compost failures prints clusters as text and JSON", async () => {
  const text = await runCli(["failures", "last 7 days", "--cluster-limit", "5"], dir);
  expect(text.exitCode).toBe(0);
  expect(text.stdout).toContain("String to replace not found in file.");

  const json = await runCli(["failures", "last 7 days", "--project", "proj", "--json"], dir);
  expect(json.exitCode).toBe(0);
  expect(JSON.parse(json.stdout).clusters[0]).toMatchObject({ tool_name: "Edit", count: 1 });
});

test("compost failures rejects invalid options", async () => {
  await expect(runCli(["failures", "today", "--limit", "0"], dir)).rejects.toThrow("positive integer");
  await expect(runCli(["failures", "today", "--now", "invalid"], dir)).rejects.toThrow("ISO timestamp");
});
