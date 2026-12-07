/**
 * `thinking: disabled` on rows that dropped the literal.
 *
 * Probed live 2026-12-07: `claude-sonnet-5-5` answers a disabled block with
 * "To turn thinking off on this model, send thinking.type between_tools";
 * `claude-opus-5-5` / `claude-fable-*` answer "thinking.type.disabled is not
 * supported for this model. Use thinking.type.adaptive". Both refusals are
 * `invalid_request`, so a caller that states disabled cannot use the row at
 * all. The ladder carries the shape per row and the builder emits it.
 */
import { describe, expect, test } from "bun:test";
import type { CanonicalRequest, ReasoningIntent } from "../../src/protocol/canonical-model";
import { canonicalToClaudeMessagesPayload } from "../../src/protocol/request/messages";

function requestFor(model: string, reasoning: ReasoningIntent): CanonicalRequest {
  return {
    model,
    messages: [{ role: "user", content: [{ kind: "text", text: "hi" }] }],
    reasoning,
    generation_controls: {},
    stream: false,
    source_surface: "messages",
  } as CanonicalRequest;
}

function thinkingOf(model: string, reasoning: ReasoningIntent): Record<string, unknown> | undefined {
  const payload = canonicalToClaudeMessagesPayload(requestFor(model, reasoning));
  return payload["thinking"] as Record<string, unknown> | undefined;
}

describe("thinking off shape per row", () => {
  test("the fast 5-5 row is told between_tools", () => {
    expect(thinkingOf("claude-sonnet-5-5", { thinking_type: "disabled" })?.["type"]).toBe(
      "between_tools",
    );
  });

  test("the adaptive-only rows are answered with adaptive thinking", () => {
    // They always think; adaptive + effort is the only off-ish shape they take.
    expect(thinkingOf("claude-opus-5-5", { thinking_type: "disabled" })?.["type"]).toBe("adaptive");
    expect(thinkingOf("claude-fable-5-2", { thinking_type: "disabled" })?.["type"]).toBe(
      "adaptive",
    );
  });

  test("rows that accept the literal are untouched", () => {
    for (const model of ["claude-opus-4-6", "claude-opus-5", "claude-haiku-5-5"]) {
      expect(thinkingOf(model, { thinking_type: "disabled" })?.["type"]).toBe("disabled");
    }
  });

  test("between_tools carries no budget", () => {
    const off = thinkingOf("claude-sonnet-5-5", { thinking_type: "disabled", budget_tokens: 2048 });
    expect(off?.["budget_tokens"]).toBeUndefined();
  });

  test("an adaptive row keeps the caller's effort alongside adaptive", () => {
    const payload = canonicalToClaudeMessagesPayload(
      requestFor("claude-opus-5-5", { thinking_type: "disabled", effort: "low" }),
    );
    expect((payload["output_config"] as Record<string, unknown>)["effort"]).toBe("low");
  });
});
