/**
 * Forced `tool_choice` and assistant prefill on the newest Claude generation.
 *
 * Both are measured refusals from the live API on `claude-opus-5-5`:
 * `tool_choice: type "tool" and "any" are not supported for this model` and
 * `This model does not support assistant message prefill. The conversation must
 * end with a user message.` Each is a hard 400 on a request the same model
 * serves once the field is rewritten or the trailing turn dropped. Older rows
 * accept both, so the quirk is generation-gated — same boundary as the
 * sampling-parameter deprecation.
 */
import { describe, expect, test } from "bun:test";
import { applyParamQuirks } from "../../src/protocol/translation/quirks";
import type { CanonicalRequest, ContentPart } from "../../src/protocol/canonical-model";

function request(model: string, body: Partial<CanonicalRequest> = {}): CanonicalRequest {
  return {
    model,
    messages: [{ role: "user", content: [{ kind: "text", text: "go" }] }],
    generation_controls: {},
    stream: false,
    source_surface: "messages",
    ...body,
  } as CanonicalRequest;
}

const assistant = (content: ContentPart[]): CanonicalRequest["messages"][number] => ({
  role: "assistant",
  content,
});

describe("forced tool_choice on the newest generation", () => {
  test("required is rewritten to auto", () => {
    const out = applyParamQuirks(request("claude-opus-5-5", { tool_choice: "required" }), "claude", "messages");
    expect(out.tool_choice).toBe("auto");
  });

  test("a named tool is rewritten to auto", () => {
    const out = applyParamQuirks(
      request("claude-opus-5-5", { tool_choice: { type: "tool", name: "Bash" } }),
      "claude",
      "messages",
    );
    expect(out.tool_choice).toBe("auto");
  });

  test("none and auto are left alone", () => {
    for (const choice of ["auto", "none"] as const) {
      const out = applyParamQuirks(request("claude-opus-5-5", { tool_choice: choice }), "claude", "messages");
      expect(out.tool_choice).toBe(choice);
    }
  });

  test("an older row keeps its forced choice", () => {
    const out = applyParamQuirks(request("claude-sonnet-4-5", { tool_choice: "required" }), "claude", "messages");
    expect(out.tool_choice).toBe("required");
  });
});

describe("assistant prefill on the newest generation", () => {
  test("a trailing text-only assistant turn is dropped", () => {
    const out = applyParamQuirks(
      request("claude-opus-5-5", {
        messages: [
          { role: "user", content: [{ kind: "text", text: "Capital of France?" }] },
          assistant([{ kind: "text", text: "Par" }]),
        ],
      }),
      "claude",
      "messages",
    );
    expect(out.messages).toHaveLength(1);
  });

  test("a trailing tool_use turn is kept", () => {
    const out = applyParamQuirks(
      request("claude-opus-5-5", {
        messages: [
          { role: "user", content: [{ kind: "text", text: "ls" }] },
          assistant([{ kind: "toolCall", call_id: "c1", name: "Bash", arguments: "{}" }]),
        ],
      }),
      "claude",
      "messages",
    );
    expect(out.messages).toHaveLength(2);
  });

  test("a user-final conversation is untouched", () => {
    const out = applyParamQuirks(request("claude-opus-5-5"), "claude", "messages");
    expect(out.messages).toHaveLength(1);
  });

  test("an older row keeps its prefill", () => {
    const out = applyParamQuirks(
      request("claude-sonnet-4-5", {
        messages: [
          { role: "user", content: [{ kind: "text", text: "Capital?" }] },
          assistant([{ kind: "text", text: "Par" }]),
        ],
      }),
      "claude",
      "messages",
    );
    expect(out.messages).toHaveLength(2);
  });
});
