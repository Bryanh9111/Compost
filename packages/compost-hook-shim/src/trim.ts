/**
 * Bound what one Claude Code hook event stores. The ledger records the
 * action (which tool, what input, what went wrong), not full tool output:
 * long strings keep their head and tail around a truncation marker, and
 * memory tool output is dropped so memory reads never re-enter a ledger.
 *
 * Only Compost's own tools are named here. The host integration lists other
 * memory servers in COMPOST_HOOK_DROP_OUTPUT_PREFIXES (comma-separated tool
 * name prefixes), which keeps this package free of other systems' names.
 */

export const FIELD_CHAR_LIMIT = 2000;
export const MEMORY_TOOL_OUTPUT = "[omitted: memory tool output]";

const OWN_TOOL_PREFIX = "mcp__compost__";
const HALF = FIELD_CHAR_LIMIT / 2;
const TOOL_INPUT_CHAR_LIMIT = 4 * FIELD_CHAR_LIMIT;

export function dropOutputPrefixesFromEnv(
  env: Record<string, string | undefined> = process.env
): string[] {
  const extra = (env["COMPOST_HOOK_DROP_OUTPUT_PREFIXES"] ?? "")
    .split(",")
    .map((prefix) => prefix.trim())
    .filter(Boolean);
  return [OWN_TOOL_PREFIX, ...extra];
}

export function trimHookEnvelope<T extends Record<string, unknown>>(
  envelope: T,
  dropOutputPrefixes: readonly string[] = [OWN_TOOL_PREFIX]
): T {
  const trimmed = capStrings(envelope) as Record<string, unknown>;
  if ("tool_input" in trimmed) trimmed["tool_input"] = boundToolInput(trimmed["tool_input"]);
  if ("tool_response" in trimmed) {
    trimmed["tool_response"] = trimToolResponse(
      trimmed["tool_name"],
      trimmed["tool_response"],
      dropOutputPrefixes
    );
  }
  return trimmed as T;
}

function trimToolResponse(
  toolName: unknown,
  response: unknown,
  dropOutputPrefixes: readonly string[]
): unknown {
  if (typeof toolName === "string" && dropOutputPrefixes.some((p) => toolName.startsWith(p))) {
    return MEMORY_TOOL_OUTPUT;
  }
  const text = typeof response === "string" ? response : JSON.stringify(response);
  if (text === undefined || text.length <= FIELD_CHAR_LIMIT) return response;
  return cutMiddle(text);
}

// Many capped strings can still add up (MultiEdit with hundreds of edits).
// Past the limit, keep the scalar fields the action ledger reads (command,
// file_path, ...) and replace nested values with their size.
function boundToolInput(input: unknown): unknown {
  const size = JSON.stringify(input)?.length ?? 0;
  if (size <= TOOL_INPUT_CHAR_LIMIT) return input;
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return omitted(input);
  }
  return Object.fromEntries(
    Object.entries(input).map(([k, v]) => [k, v !== null && typeof v === "object" ? omitted(v) : v])
  );
}

function omitted(value: unknown): string {
  return `[omitted: ${JSON.stringify(value)?.length ?? 0} chars]`;
}

function capStrings(value: unknown): unknown {
  if (typeof value === "string") {
    return value.length > FIELD_CHAR_LIMIT ? cutMiddle(value) : value;
  }
  if (Array.isArray(value)) return value.map(capStrings);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, capStrings(v)]));
  }
  return value;
}

function cutMiddle(text: string): string {
  const dropped = text.length - 2 * HALF;
  return `${text.slice(0, HALF)}\n...[truncated ${dropped} chars]...\n${text.slice(-HALF)}`;
}
