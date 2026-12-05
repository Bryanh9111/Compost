import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { applyMigrations } from "../src/schema/migrator";
import { upsertPolicies } from "../src/policies/registry";
import { appendToOutbox, drainOne } from "../src/ledger/outbox";
import {
  clusterToolFailures,
  errorSignature,
  formatToolFailures,
} from "../src/metacognitive/tool-failures";

describe("errorSignature", () => {
  test("a Bash failure is named by its last output line", () => {
    expect(errorSignature("Exit code 1\nrunning 42 tests\nValueError: bad value 7")).toBe(
      "Exit code <n>: ValueError: bad value <n>"
    );
  });

  test("a Bash failure without output keeps the exit code", () => {
    expect(errorSignature("Exit code 2")).toBe("Exit code <n>");
  });

  test("other tools are named by their first line, without the tool_use_error wrapper", () => {
    expect(
      errorSignature("<tool_use_error>String to replace not found in file.\nString: foo</tool_use_error>")
    ).toBe("String to replace not found in file.");
  });

  test("paths, ids and numbers do not split a cluster", () => {
    const a = errorSignature('File does not exist. Note: your current working directory is /Users/a/repo');
    const b = errorSignature('File does not exist. Note: your current working directory is ~/other/repo');
    expect(a).toBe(b);
    expect(errorSignature("commit 3f2a9c1d not found in 019dd08b-e72f-7a10-9c3e-5b1d2e3f4a5b")).toBe(
      "commit <id> not found in <id>"
    );
  });

  test("numbers with units and decimals do not split a cluster", () => {
    expect(errorSignature("Exit code 1\nRan 935 tests across 94 files. [41.65s]")).toBe(
      errorSignature("Exit code 1\nRan 12 tests across 3 files. [2.07s]")
    );
    expect(errorSignature("Exit code 1\nbundle is 291.5KB after 120000ms")).toBe(
      "Exit code <n>: bundle is <n>KB after <n>ms"
    );
  });

  test("relative paths and long opaque ids do not split a cluster", () => {
    expect(errorSignature("Exit code 2\npackages/a.ts(12,5): error TS2322: bad type")).toBe(
      errorSignature("Exit code 2\nsrc/b.ts(3,1): error TS2322: bad type")
    );
    expect(errorSignature("request req_011CSabcdef123456 failed")).toBe(
      errorSignature("request req_022XYzzzzzz987654 failed")
    );
  });

  test("a long line is capped", () => {
    expect(errorSignature(`boom ${"x".repeat(500)}`).length).toBeLessThanOrEqual(160);
  });
});

describe("clusterToolFailures", () => {
  let db: Database;
  let tmpDir: string;
  let seq = 0;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "compost-tool-failures-"));
    db = new Database(join(tmpDir, "ledger.db"));
    applyMigrations(db);
    upsertPolicies(db);
  });

  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function hookEvent(fields: Record<string, unknown>): void {
    seq += 1;
    const session = String(fields["session_id"] ?? "s1");
    const cwd = String(fields["cwd"] ?? "/workspace/Compost");
    appendToOutbox(db, {
      adapter: "compost-adapter-claude-code",
      source_id: `claude-code:${session}:${cwd}`,
      source_kind: "claude-code",
      source_uri: `claude-code://${cwd}`,
      idempotency_key: `failure-${seq}`,
      trust_tier: "first_party",
      transform_policy: "tp-2026-04",
      payload: JSON.stringify({
        session_id: session,
        cwd,
        tool_use_id: `toolu_${seq}`,
        metadata: { hook_event: "post-tool-use-failure" },
        ...fields,
      }),
    });
    expect(drainOne(db)).toBeTruthy();
  }

  function failure(tool: string, error: string, extra: Record<string, unknown> = {}): void {
    hookEvent({ hook_event_name: "PostToolUseFailure", tool_name: tool, tool_input: {}, error, ...extra });
  }

  test("groups failures by tool and signature, most frequent first", () => {
    failure("Bash", "Exit code 1\nTraceback\nKeyError: 'id'", { session_id: "s1" });
    failure("Bash", "Exit code 1\nTraceback\nKeyError: 'id'", { session_id: "s2" });
    failure("Bash", "Exit code 3\nother\nKeyError: 'id'", { session_id: "s2" });
    failure("Read", "File does not exist.");
    hookEvent({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_response: { stdout: "ok" } });

    const report = clusterToolFailures(db, "last 7 days");

    expect(report.scanned_failure_count).toBe(4);
    expect(report.cluster_count).toBe(2);
    const [bash, read] = report.clusters;
    expect(bash).toMatchObject({
      tool_name: "Bash",
      signature: "Exit code <n>: KeyError: 'id'",
      count: 3,
      session_count: 2,
    });
    expect(bash!.examples.length).toBe(3);
    expect(bash!.projects).toEqual([{ key: "Compost", count: 3 }]);
    expect(read).toMatchObject({ tool_name: "Read", count: 1 });
  });

  test("filters by project", () => {
    failure("Bash", "Exit code 1\nboom", { cwd: "/workspace/Compost" });
    failure("Bash", "Exit code 1\nboom", { cwd: "/workspace/Engram" });

    const report = clusterToolFailures(db, "last 7 days", { project: "Engram" });

    expect(report.scanned_failure_count).toBe(1);
    expect(report.clusters[0]!.projects).toEqual([{ key: "Engram", count: 1 }]);
  });

  test("a user interrupt is not a tool failure", () => {
    failure("Bash", "Exit code 130\nInterrupted", { is_interrupt: true });
    failure("Bash", "Exit code 1\nboom");

    const report = clusterToolFailures(db, "last 7 days");

    expect(report.scanned_failure_count).toBe(1);
    expect(report.clusters[0]!.signature).toBe("Exit code <n>: boom");
  });

  test("says when the scan limit cut the window short", () => {
    failure("Bash", "Exit code 1\none");
    failure("Bash", "Exit code 1\ntwo");
    failure("Bash", "Exit code 1\nthree");

    const limited = clusterToolFailures(db, "last 7 days", { limit: 2 });
    const full = clusterToolFailures(db, "last 7 days");

    expect(limited.scan_limit_reached).toBe(true);
    expect(formatToolFailures(limited)).toContain("--limit");
    expect(full.scan_limit_reached).toBe(false);
  });

  test("caps the number of clusters returned but reports the total", () => {
    failure("Bash", "Exit code 1\nfirst");
    failure("Bash", "Exit code 1\nsecond");
    failure("Bash", "Exit code 1\nthird");

    const report = clusterToolFailures(db, "last 7 days", { clusterLimit: 2 });

    expect(report.cluster_count).toBe(3);
    expect(report.clusters.length).toBe(2);
  });

  test("an empty window explains where failures come from", () => {
    const report = clusterToolFailures(db, "last 7 days");

    expect(report.clusters).toEqual([]);
    expect(report.empty_hint).toContain("PostToolUseFailure");
    expect(formatToolFailures(report)).toContain("PostToolUseFailure");
  });

  test("the text report shows the count, tool, signature and an example", () => {
    failure("Edit", "<tool_use_error>String to replace not found in file.</tool_use_error>");

    const text = formatToolFailures(clusterToolFailures(db, "last 7 days"));

    expect(text).toContain("Edit");
    expect(text).toContain("String to replace not found in file.");
    expect(text).toMatch(/^\s+1\s/m);
  });
});
