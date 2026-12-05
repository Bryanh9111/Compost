import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const MAIN = join(import.meta.dir, "../src/main.ts");

describe("compost hook <event>", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "compost-hook-cmd-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function hook(
    event: string,
    body: Record<string, unknown>,
    env: Record<string, string> = {}
  ): Promise<void> {
    const proc = Bun.spawn(["bun", MAIN, "hook", event], {
      stdin: new Blob([JSON.stringify(body)]),
      env: { ...process.env, COMPOST_DATA_DIR: dataDir, ...env },
      stdout: "ignore",
      stderr: "pipe",
    });
    expect(await proc.exited).toBe(0);
  }

  function storedContent(): Record<string, unknown> {
    const db = new Database(join(dataDir, "ledger.db"));
    const row = db.query("SELECT payload FROM observe_outbox").get() as { payload: string };
    db.close();
    const outer = JSON.parse(row.payload) as { content: string };
    return JSON.parse(outer.content) as Record<string, unknown>;
  }

  test("stores a large tool output trimmed, like the hook shim", async () => {
    await hook("post-tool-use", {
      session_id: "s1",
      cwd: "/tmp/p",
      hook_event_name: "PostToolUse",
      tool_name: "Read",
      tool_input: { file_path: "/tmp/p/big.log" },
      tool_response: { file: { content: "row\n".repeat(100_000) } },
      tool_use_id: "toolu_cli_1",
    });

    const content = storedContent();
    expect(JSON.stringify(content).length).toBeLessThan(10_000);
    expect(content["tool_input"]).toEqual({ file_path: "/tmp/p/big.log" });
  }, 30_000);

  test("a locked ledger drops the event without failing the hook", async () => {
    const { applyMigrations } = await import("../../compost-core/src/schema/migrator");
    const holder = new Database(join(dataDir, "ledger.db"), { create: true });
    holder.exec("PRAGMA journal_mode = WAL");
    applyMigrations(holder);
    holder.exec("BEGIN IMMEDIATE");
    try {
      const proc = Bun.spawn(["bun", MAIN, "hook", "post-tool-use"], {
        stdin: new Blob([JSON.stringify({ session_id: "s1", hook_event_name: "PostToolUse", tool_use_id: "t" })]),
        env: { ...process.env, COMPOST_DATA_DIR: dataDir },
        stdout: "ignore",
        stderr: "pipe",
      });
      expect(await proc.exited).toBe(0);
      expect(await new Response(proc.stderr).text()).toContain("event not recorded");
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
  }, 30_000);

  async function cli(...args: string[]): Promise<string> {
    const proc = Bun.spawn(["bun", MAIN, ...args], {
      env: { ...process.env, COMPOST_DATA_DIR: dataDir },
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    return out;
  }

  test("a captured failure is clustered by `compost failures` after drain", async () => {
    await hook("post-tool-use-failure", {
      session_id: "s9",
      cwd: "/tmp/proj",
      hook_event_name: "PostToolUseFailure",
      tool_name: "Bash",
      tool_input: { command: "python3 run.py" },
      tool_use_id: "toolu_cli_fail",
      error: "Exit code 1\nTraceback (most recent call last):\nKeyError: 'id'",
    });
    await cli("drain");

    const report = JSON.parse(await cli("failures", "last 7 days", "--json")) as {
      clusters: Array<{ tool_name: string; signature: string; count: number }>;
    };
    expect(report.clusters).toEqual([
      expect.objectContaining({ tool_name: "Bash", signature: "Exit code <n>: KeyError: 'id'", count: 1 }),
    ]);
    expect(await cli("failures", "last 7 days")).toContain("KeyError: 'id'");
  }, 60_000);

  test("drops output for tool prefixes named in COMPOST_HOOK_DROP_OUTPUT_PREFIXES", async () => {
    await hook(
      "post-tool-use",
      {
        session_id: "s1",
        cwd: "/tmp/p",
        hook_event_name: "PostToolUse",
        tool_name: "mcp__engram__recall",
        tool_input: { query: "retry budget" },
        tool_response: [{ id: "abc", content: "remembered text" }],
        tool_use_id: "toolu_cli_2",
      },
      { COMPOST_HOOK_DROP_OUTPUT_PREFIXES: "mcp__engram__" }
    );

    expect(storedContent()["tool_response"]).toBe("[omitted: memory tool output]");
  }, 30_000);
});
