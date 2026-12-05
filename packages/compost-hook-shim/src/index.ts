/**
 * compost-hook-shim — fast cold-start hook handler for Claude Code integration.
 *
 * Spec §3b.3: loads only SQLite, no TypeScript bootstrap, no workspace resolution.
 * Target: ≤ 20ms cold (8ms lib + 5ms SQLite append + 7ms overhead).
 *
 * Invoked by Claude Code hooks as: bun packages/compost-hook-shim/src/index.ts <event>
 * Reads JSON envelope from stdin, appends to observe_outbox, exits 0.
 */

import { Database } from "bun:sqlite";
import { join } from "path";
import { homedir } from "os";
import { createHash } from "crypto";
import { scrubEnvelope, type Envelope } from "./pii";
import { dropOutputPrefixesFromEnv, trimHookEnvelope } from "./trim";
import { stampUnkeyedEvent } from "./receipt";

const ADAPTER_NAME = "compost-adapter-claude-code";

// Claude Code sends a flat object (session_id, cwd, hook_event_name, plus
// event fields such as tool_name, tool_input, tool_response, error). Older
// fixtures nest event data under `payload`; both shapes are stored as-is.
interface HookEnvelope extends Envelope {
  hook_event_name: string;
  session_id: string;
  cwd: string;
  metadata?: Record<string, unknown>;
}

function computeIdempotencyKey(
  adapter: string,
  sourceId: string,
  content: string
): string {
  return createHash("sha256")
    .update(adapter + sourceId + content)
    .digest("hex");
}

async function main(): Promise<void> {
  const eventName = process.argv[2];
  if (!eventName) {
    process.exit(2);
  }

  // Decode stdin as a whole: decoding chunk by chunk splits multibyte
  // characters that straddle a chunk boundary.
  const input = await Bun.stdin.text();

  if (!input.trim()) {
    // Empty stdin is valid for measurement-warmup events
    if (eventName === "measurement-warmup") {
      process.exit(0);
    }
    process.stderr.write("compost hook: empty stdin\n");
    process.exit(2);
  }

  let envelope: HookEnvelope;
  try {
    envelope = JSON.parse(input);
  } catch {
    process.stderr.write("compost hook: invalid JSON on stdin\n");
    process.exit(2);
  }

  // Inject hook_event into top-level metadata so drain writes it to observations.metadata
  envelope.metadata = { ...envelope.metadata, hook_event: eventName };

  // PII scrub: regex blocklist redacts CC/SSH keys/API tokens/env secrets
  // anywhere in the envelope before it touches disk. Strict mode (opt-in via
  // COMPOST_PII_STRICT=true env) additionally redacts raw 13-19 digit
  // sequences that fail Luhn — catches non-CC numeric leaks at higher FP rate.
  // Scrub before trimming so a secret is never cut in half and missed.
  const strictMode = process.env.COMPOST_PII_STRICT === "true";
  const scrubResult = scrubEnvelope(envelope, { strict: strictMode });
  envelope = stampUnkeyedEvent(
    trimHookEnvelope(scrubResult.envelope, dropOutputPrefixesFromEnv())
  );
  // Optional: telemetry hook could log scrubResult.redactions here.

  const dataDir = process.env.COMPOST_DATA_DIR || join(homedir(), ".compost");
  const dbPath = join(dataDir, "ledger.db");

  const sourceId = `claude-code:${envelope.session_id}:${envelope.cwd}`;
  const sourceUri = `claude-code://${envelope.cwd}`;
  // Idempotency key computed over the whole SCRUBBED envelope — ensures a
  // secret and its redacted form do not produce two separate outbox rows for
  // the same user event. Claude Code sends a flat object with no `payload`
  // key, so hashing `payload` alone gave every event in a session one key.
  const idempotencyKey = computeIdempotencyKey(
    ADAPTER_NAME,
    sourceId,
    JSON.stringify(envelope)
  );

  // Get active policy from policies table, fallback to tp-2026-04
  let transformPolicy = "tp-2026-04";

  const db = new Database(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 500");
    db.exec("PRAGMA journal_mode = WAL");

    // Try to read active policy
    const policyRow = db
      .query(
        "SELECT policy_id FROM policies ORDER BY effective_from DESC LIMIT 1"
      )
      .get() as { policy_id: string } | null;
    if (policyRow) {
      transformPolicy = policyRow.policy_id;
    }

    // INSERT OR IGNORE into observe_outbox (spec §1.6.1)
    db.run(
      `INSERT OR IGNORE INTO observe_outbox (
        adapter, source_id, source_kind, source_uri, idempotency_key,
        trust_tier, transform_policy, payload
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        ADAPTER_NAME,
        sourceId,
        "claude-code",
        sourceUri,
        idempotencyKey,
        "first_party",
        transformPolicy,
        JSON.stringify(envelope), // store envelope with injected metadata
      ]
    );
  } finally {
    db.close();
  }

  // Exit 0 — success (spec §3b.2: exit 0 = no objection)
  process.exit(0);
}

// Capture is best effort: a busy or broken ledger loses this event, but
// exit 2 would make Claude Code report a hook error on the user's tool call.
main().catch((err) => {
  process.stderr.write(`compost hook: event not recorded: ${err}\n`);
  process.exit(0);
});
