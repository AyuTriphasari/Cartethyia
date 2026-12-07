/**
 * `cache_control` breakpoint ceiling on the Messages wire.
 *
 * Anthropic accepts at most four blocks carrying `cache_control` and answers a
 * fifth with a terminal `invalid_request: A maximum of 4 blocks with
 * cache_control may be provided. Found 5.` — the caller cannot fix it, because
 * the extra marks come from the gateway itself (last system block, last tool)
 * stacked on top of a caller that already spent its four, which is what an
 * agent turn does.
 */
import { describe, expect, test } from "bun:test";
import type { CanonicalRequest, ToolDefinition } from "../../src/protocol/canonical-model";
import { canonicalToClaudeMessagesPayload } from "../../src/protocol/request/messages";

function tool(name: string): ToolDefinition {
  return { name, jsonSchema: { type: "object", properties: {} } };
}

function turn(
  text: string,
  breakpoint = false,
): CanonicalRequest["messages"][number] {
  return {
    role: "user",
    content: [{ kind: "text", text, ...(breakpoint ? { cache_control: true } : {}) }],
  } as CanonicalRequest["messages"][number];
}

function requestWith(
  breakpoints: number[] | undefined,
  toolCount: number,
): CanonicalRequest {
  return {
    model: "claude-opus-4-6",
    system: [{ kind: "text", text: "sys" }],
    tools: Array.from({ length: toolCount }, (_v, index) => tool(`t${index}`)),
    messages: [
      turn("a", true),
      turn("b", true),
      turn("c", true),
      turn("d", true),
      turn("e", true),
    ],
    ...(breakpoints === undefined
      ? {}
      : { cache_hint: { kind: "breakpoint" as const, list: breakpoints } }),
    generation_controls: {},
    stream: false,
    source_surface: "messages",
  } as CanonicalRequest;
}

function countBreakpoints(payload: Record<string, unknown>): number {
  let total = 0;
  const count = (blocks: unknown): void => {
    if (!Array.isArray(blocks)) return;
    for (const block of blocks) {
      if (block !== null && typeof block === "object" && "cache_control" in block) total += 1;
    }
  };
  count(payload["system"]);
  count(payload["tools"]);
  for (const message of (payload["messages"] as Record<string, unknown>[]) ?? []) {
    count(message["content"]);
  }
  return total;
}

describe("cache_control ceiling", () => {
  test("caller four plus the gateway pair is capped at four", () => {
    // The reported failure: four caller breakpoints + system + tool marker = 6.
    const payload = canonicalToClaudeMessagesPayload(requestWith([1, 2, 3, 4], 3));
    expect(countBreakpoints(payload)).toBe(4);
  });

  test("the caller's own breakpoints survive, the gateway pair goes", () => {
    // The last four in payload order are the caller's deepest prefixes.
    const payload = canonicalToClaudeMessagesPayload(requestWith([1, 2, 3, 4], 3));
    const system = payload["system"] as Record<string, unknown>[];
    const tools = payload["tools"] as Record<string, unknown>[];
    expect(system.at(-1)?.["cache_control"]).toBeUndefined();
    expect(tools.at(-1)?.["cache_control"]).toBeUndefined();
    const messages = payload["messages"] as Record<string, unknown>[];
    const marked = messages.flatMap((message) =>
      (message["content"] as Record<string, unknown>[]).filter((block) => "cache_control" in block),
    );
    expect(marked).toHaveLength(4);
  });

  test("a single breakpoint keeps everything", () => {
    const payload = canonicalToClaudeMessagesPayload(requestWith([1], 2));
    expect(countBreakpoints(payload)).toBe(3);
    expect((payload["system"] as Record<string, unknown>[]).at(-1)?.["cache_control"]).toBeDefined();
  });

  test("the default trailing mark plus system and tool stays under the ceiling", () => {
    // No caller hint: the builder's own trailing stable-prefix mark (default
    // position 0), system, and last tool — three, one spare.
    const payload = canonicalToClaudeMessagesPayload(requestWith(undefined, 2));
    expect(countBreakpoints(payload)).toBe(3);
  });
});
