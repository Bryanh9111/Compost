/**
 * Events with a tool_use_id are unique by content. Others (SessionStart
 * after each compaction, SessionEnd) can repeat byte for byte within one
 * session, and the outbox keys rows on content, so stamp them with the time
 * the hook received them. Envelopes that carry their own `timestamp` (older
 * fixtures) keep replay idempotency.
 */
export function stampUnkeyedEvent<T extends Record<string, unknown>>(
  envelope: T,
  now: Date = new Date()
): T {
  if (envelope["tool_use_id"] !== undefined || envelope["timestamp"] !== undefined) {
    return envelope;
  }
  return { ...envelope, received_at: now.toISOString() };
}
