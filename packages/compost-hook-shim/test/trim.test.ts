import { describe, expect, test } from "bun:test";
import {
  dropOutputPrefixesFromEnv,
  FIELD_CHAR_LIMIT,
  MEMORY_TOOL_OUTPUT,
  trimHookEnvelope,
} from "../src/trim";

function toolEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    session_id: "s1",
    transcript_path: "/tmp/t.jsonl",
    cwd: "/tmp/project",
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command: "git status --short", description: "Show status" },
    tool_response: { stdout: "M a.ts", stderr: "", interrupted: false },
    tool_use_id: "toolu_01",
    ...overrides,
  };
}

describe("trimHookEnvelope", () => {
  test("leaves a small event unchanged", () => {
    const event = toolEvent();

    expect(trimHookEnvelope(event)).toEqual(event);
  });

  test("cuts the middle of a long tool_input string and keeps both ends", () => {
    const command = `head-${"x".repeat(FIELD_CHAR_LIMIT * 3)}-tail`;

    const trimmed = trimHookEnvelope(toolEvent({ tool_input: { command, description: "d" } }));
    const input = trimmed["tool_input"] as Record<string, string>;

    expect(input.command.length).toBeLessThan(FIELD_CHAR_LIMIT + 100);
    expect(input.command.startsWith("head-")).toBe(true);
    expect(input.command.endsWith("-tail")).toBe(true);
    expect(input.command).toContain("[truncated ");
    expect(input.description).toBe("d");
  });

  test("turns a long tool_response into a bounded string", () => {
    const response = { file: { content: "y".repeat(FIELD_CHAR_LIMIT * 5) } };

    const trimmed = trimHookEnvelope(toolEvent({ tool_name: "Read", tool_response: response }));

    expect(typeof trimmed["tool_response"]).toBe("string");
    expect((trimmed["tool_response"] as string).length).toBeLessThan(FIELD_CHAR_LIMIT + 100);
  });

  test("keeps the last line of a long error, where the cause usually is", () => {
    const error = `Exit code 1\n${"noise\n".repeat(FIELD_CHAR_LIMIT)}ValueError: bad input`;

    const trimmed = trimHookEnvelope(toolEvent({ hook_event_name: "PostToolUseFailure", error }));

    const kept = trimmed["error"] as string;
    expect(kept.startsWith("Exit code 1")).toBe(true);
    expect(kept.endsWith("ValueError: bad input")).toBe(true);
  });

  test("drops Compost's own tool output by default, so ledger reads never re-enter it", () => {
    const trimmed = trimHookEnvelope(
      toolEvent({ tool_name: "mcp__compost__compost_query", tool_response: { hits: ["short"] } })
    );

    expect(trimmed["tool_response"]).toBe(MEMORY_TOOL_OUTPUT);
    expect(trimmed["tool_input"]).toEqual(toolEvent()["tool_input"]);
  });

  test("drops output for extra prefixes the host integration configures", () => {
    const prefixes = dropOutputPrefixesFromEnv({ COMPOST_HOOK_DROP_OUTPUT_PREFIXES: " mcp__engram__ ,," });
    const event = toolEvent({ tool_name: "mcp__engram__recall", tool_response: [{ id: "a" }] });

    expect(prefixes).toEqual(["mcp__compost__", "mcp__engram__"]);
    expect(trimHookEnvelope(event, prefixes)["tool_response"]).toBe(MEMORY_TOOL_OUTPUT);
    expect(trimHookEnvelope(event)["tool_response"]).toEqual([{ id: "a" }]);
  });

  test("caps strings nested in arrays and objects of tool_input", () => {
    const long = "e".repeat(FIELD_CHAR_LIMIT * 2);

    const trimmed = trimHookEnvelope(
      toolEvent({ tool_name: "MultiEdit", tool_input: { edits: [{ old_string: long, new_string: "n" }] } })
    );

    const edit = (trimmed["tool_input"] as { edits: Array<Record<string, string>> }).edits[0]!;
    expect(edit.old_string.length).toBeLessThan(FIELD_CHAR_LIMIT + 100);
    expect(edit.new_string).toBe("n");
  });

  test("keeps output of other MCP tools", () => {
    const response = { ok: true };

    const trimmed = trimHookEnvelope(
      toolEvent({ tool_name: "mcp__plugin_claude-mem_mcp-search__search", tool_response: response })
    );

    expect(trimmed["tool_response"]).toEqual(response);
  });

  test("caps long strings anywhere in the event, prompt included", () => {
    const prompt = "z".repeat(FIELD_CHAR_LIMIT * 2);

    const trimmed = trimHookEnvelope({ hook_event_name: "UserPromptSubmit", prompt });

    expect((trimmed["prompt"] as string).length).toBeLessThan(FIELD_CHAR_LIMIT + 100);
  });

  test("bounds the total size of tool_input and keeps its scalar fields", () => {
    const edits = Array.from({ length: 200 }, () => ({ old_string: "o".repeat(1500), new_string: "n" }));

    const trimmed = trimHookEnvelope(
      toolEvent({ tool_name: "MultiEdit", tool_input: { file_path: "/tmp/project/a.ts", edits } })
    );

    const input = trimmed["tool_input"] as Record<string, unknown>;
    expect(JSON.stringify(input).length).toBeLessThan(FIELD_CHAR_LIMIT * 5);
    expect(input["file_path"]).toBe("/tmp/project/a.ts");
    expect(input["edits"]).toMatch(/^\[omitted: \d+ chars\]$/);
  });
});
