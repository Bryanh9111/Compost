import type { Database } from "bun:sqlite";
import {
  parseActionTimelineWindow,
  type ActionTimelineWindow,
} from "./action-timeline";

/**
 * Deterministic clustering of Claude Code tool failures (PostToolUseFailure
 * hook events) from action_log. Read-only: no LLM, no writes. A failure's
 * signature is one line of its error text with paths, ids and numbers
 * replaced, so the same cause groups together across runs and projects.
 */

export interface ToolFailureOptions {
  project?: string;
  limit?: number;
  clusterLimit?: number;
  now?: Date;
}

export interface ToolFailureExample {
  action_id: string;
  when_ts: string;
  project: string | null;
  error_line: string;
}

export interface ToolFailureCluster {
  tool_name: string;
  signature: string;
  count: number;
  session_count: number;
  projects: Array<{ key: string; count: number }>;
  first_seen: string;
  last_seen: string;
  examples: ToolFailureExample[];
}

export interface ToolFailureReport {
  expression: string;
  generated_at: string;
  window: ActionTimelineWindow;
  project: string | null;
  scanned_failure_count: number;
  scanned_limit: number;
  scan_limit_reached: boolean;
  cluster_count: number;
  clusters: ToolFailureCluster[];
  empty_hint: string | null;
}

interface FailureRow {
  action_id: string;
  when_ts: string;
  project: string | null;
  session_id: string | null;
  tool_name: string;
  error: string;
}

const MAX_SCAN_LIMIT = 20_000;
const MAX_CLUSTER_LIMIT = 100;
const EXAMPLE_LIMIT = 3;
const SIGNATURE_CHARS = 160;
const LINE_CHARS = 200;
const EMPTY_HINT =
  "No Claude Code tool failures in this window. They are captured only while the PostToolUseFailure hook runs `compost hook post-tool-use-failure` (or the hook shim).";

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const PATH_RE = /(?<![\w.~])(?:~\/|\/)[^\s'"`:,()[\]{}<>]+/g;
const RELATIVE_PATH_RE = /(?<![\w.~/<])[\w.-]+(?:\/[\w.-]+)+/g;
const HEX_RE = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,}\b/gi;
const OPAQUE_ID_RE = /\b(?=\w*\d)(?=\w*[A-Za-z])\w{12,}\b/g;
// No trailing word boundary, so "12.37s" and "291.5KB" lose their number too.
const NUM_RE = /(?<![A-Za-z_])\d+(?:\.\d+)*/g;
const BASH_EXIT_RE = /^exit code \d+$/i;

export function errorSignature(error: string): string {
  return normalize(causeLine(error)).slice(0, SIGNATURE_CHARS);
}

export function clusterToolFailures(
  db: Database,
  expression: string,
  opts: ToolFailureOptions = {}
): ToolFailureReport {
  const cleanedExpression = expression.trim();
  const now = opts.now ?? new Date();
  const window = parseActionTimelineWindow(cleanedExpression, now);
  const scanLimit = clamp(opts.limit ?? 5000, MAX_SCAN_LIMIT);
  const clusterLimit = clamp(opts.clusterLimit ?? 15, MAX_CLUSTER_LIMIT);
  const { failures, limitReached } = loadFailures(db, window, opts.project, scanLimit);
  const clusters = groupFailures(failures);

  return {
    expression: cleanedExpression,
    generated_at: now.toISOString(),
    window,
    project: opts.project ?? null,
    scanned_failure_count: failures.length,
    scanned_limit: scanLimit,
    scan_limit_reached: limitReached,
    cluster_count: clusters.length,
    clusters: clusters.slice(0, clusterLimit),
    empty_hint: failures.length === 0 ? EMPTY_HINT : null,
  };
}

export function formatToolFailures(report: ToolFailureReport): string {
  const lines = [
    `Claude Code tool failures: ${report.window.label} (${report.window.start_ts} to ${report.window.end_ts})`,
  ];
  if (report.project) lines.push(`project: ${report.project}`);
  if (report.empty_hint) return `${[...lines, report.empty_hint].join("\n")}\n`;

  const shown = report.clusters.length < report.cluster_count ? `, showing ${report.clusters.length}` : "";
  lines.push(`${report.scanned_failure_count} failures in ${report.cluster_count} clusters${shown}`);
  if (report.scan_limit_reached) {
    lines.push(
      `Only the newest ${report.scanned_limit} failures were read; raise --limit to cover the whole window.`
    );
  }
  lines.push("");
  for (const cluster of report.clusters) {
    const projects = cluster.projects.map((p) => `${p.key} ${p.count}`).join(", ");
    lines.push(`${String(cluster.count).padStart(5)}  ${cluster.tool_name}  ${cluster.signature}`);
    lines.push(`       sessions ${cluster.session_count} | ${projects} | last ${cluster.last_seen}`);
    lines.push(`       e.g. ${cluster.examples[0]?.error_line ?? ""}`);
  }
  return `${lines.join("\n")}\n`;
}

function loadFailures(
  db: Database,
  window: ActionTimelineWindow,
  project: string | undefined,
  limit: number
): { failures: FailureRow[]; limitReached: boolean } {
  // what_text is written by the action processor ("Claude Code
  // PostToolUseFailure <tool> in <project>: ..."). Filtering on it avoids
  // reading raw_bytes for every action in the window; parseFailure still
  // checks the event itself.
  const where = [
    "a.source_system = 'claude-code'",
    "julianday(a.when_ts) >= julianday(?)",
    "julianday(a.when_ts) < julianday(?)",
    "a.what_text LIKE 'Claude Code PostToolUseFailure %'",
  ];
  const params: Array<string | number> = [window.start_ts, window.end_ts];
  if (project) {
    where.push("a.project = ?");
    params.push(project);
  }
  params.push(limit);

  const rows = db
    .query(
      `SELECT a.action_id, a.when_ts, a.project, o.raw_bytes
       FROM action_log a
       JOIN observations o ON o.observe_id = a.source_observe_id
       WHERE ${where.join(" AND ")}
       ORDER BY julianday(a.when_ts) DESC, a.action_id
       LIMIT ?`
    )
    .all(...params) as Array<{
    action_id: string;
    when_ts: string;
    project: string | null;
    raw_bytes: Uint8Array | null;
  }>;

  const failures = rows.flatMap((row) => {
    const failure = parseFailure(row.raw_bytes);
    return failure ? [{ action_id: row.action_id, when_ts: row.when_ts, project: row.project, ...failure }] : [];
  });
  return { failures, limitReached: rows.length >= limit };
}

function parseFailure(
  raw: Uint8Array | null
): Pick<FailureRow, "session_id" | "tool_name" | "error"> | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const event = parsed as Record<string, unknown>;
  if (event["hook_event_name"] !== "PostToolUseFailure") return null;
  // A user interrupt stops the tool; it is not the tool failing.
  if (event["is_interrupt"] === true) return null;
  return {
    session_id: typeof event["session_id"] === "string" ? event["session_id"] : null,
    tool_name: typeof event["tool_name"] === "string" ? event["tool_name"] : "(unknown tool)",
    error: typeof event["error"] === "string" ? event["error"] : "",
  };
}

function groupFailures(failures: FailureRow[]): ToolFailureCluster[] {
  const groups = new Map<string, FailureRow[]>();
  for (const failure of failures) {
    const key = `${failure.tool_name}\u0000${errorSignature(failure.error)}`;
    groups.set(key, [...(groups.get(key) ?? []), failure]);
  }

  // `failures` arrive newest first, so each group's rows are newest first.
  const clusters = [...groups.values()].map((rows): ToolFailureCluster => ({
    tool_name: rows[0]!.tool_name,
    signature: errorSignature(rows[0]!.error),
    count: rows.length,
    session_count: new Set(rows.map((r) => r.session_id ?? r.action_id)).size,
    projects: countProjects(rows),
    first_seen: rows[rows.length - 1]!.when_ts,
    last_seen: rows[0]!.when_ts,
    examples: rows.slice(0, EXAMPLE_LIMIT).map((r) => ({
      action_id: r.action_id,
      when_ts: r.when_ts,
      project: r.project,
      error_line: causeLine(r.error).slice(0, LINE_CHARS),
    })),
  }));

  return clusters.sort(
    (a, b) =>
      b.count - a.count ||
      b.last_seen.localeCompare(a.last_seen) ||
      a.tool_name.localeCompare(b.tool_name) ||
      a.signature.localeCompare(b.signature)
  );
}

function countProjects(rows: FailureRow[]): Array<{ key: string; count: number }> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const key = row.project ?? "(none)";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

// Bash failures read "Exit code N" followed by the command's output, whose
// last line usually names the cause (the exception, the linter summary).
// Other tools put the cause on the first line.
function causeLine(error: string): string {
  const lines = error
    .replace(/<\/?tool_use_error>/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const first = lines[0] ?? "(no error text)";
  if (BASH_EXIT_RE.test(first) && lines.length > 1) return `${first}: ${lines[lines.length - 1]}`;
  return first;
}

function normalize(line: string): string {
  return line
    .replace(UUID_RE, "<id>")
    .replace(PATH_RE, "<path>")
    .replace(RELATIVE_PATH_RE, "<path>")
    .replace(HEX_RE, "<id>")
    .replace(OPAQUE_ID_RE, "<id>")
    .replace(NUM_RE, "<n>")
    .replace(/\s+/g, " ")
    .trim();
}

function clamp(value: number, max: number): number {
  return Math.max(1, Math.min(value, max));
}
