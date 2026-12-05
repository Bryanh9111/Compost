import { Command } from "@commander-js/extra-typings";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "fs";
import { join } from "path";
import { applyMigrations } from "../../../compost-core/src/schema/migrator";
import {
  clusterToolFailures,
  formatToolFailures,
} from "../../../compost-core/src/metacognitive/tool-failures";

const DEFAULT_DATA_DIR = join(process.env["HOME"] ?? "/tmp", ".compost");

function openDb(): Database {
  const dataDir = process.env["COMPOST_DATA_DIR"] ?? DEFAULT_DATA_DIR;
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const db = new Database(join(dataDir, "ledger.db"), { create: true });
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("PRAGMA foreign_keys=ON");
  applyMigrations(db);
  return db;
}

function parsePositiveInteger(value: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new Error(`expected a positive integer, got ${value}`);
  }
  return parsed;
}

function parseDateOption(value: string): Date {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`expected an ISO timestamp, got ${value}`);
  }
  return parsed;
}

export function registerFailures(program: Command): void {
  program
    .command("failures")
    .description("Cluster Claude Code tool failures in action_log by tool and error signature (read-only)")
    .argument(
      "<when>",
      "Date expression: today, yesterday, this week, last week, this month, last month, last N days, or YYYY-MM-DD"
    )
    .option("--project <name>", "Filter failures by project")
    .option("--limit <n>", "Maximum failures to scan", parsePositiveInteger, 5000)
    .option("--cluster-limit <n>", "Maximum clusters to return", parsePositiveInteger, 15)
    .option("--now <iso>", "Override current time for deterministic checks", parseDateOption)
    .option("--json", "Emit JSON report", false)
    .action((when, opts) => {
      const db = openDb();
      try {
        const report = clusterToolFailures(db, when, {
          project: opts.project,
          limit: opts.limit,
          clusterLimit: opts.clusterLimit,
          now: opts.now,
        });
        process.stdout.write(
          opts.json ? `${JSON.stringify(report, null, 2)}\n` : formatToolFailures(report)
        );
      } finally {
        db.close();
      }
    });
}
