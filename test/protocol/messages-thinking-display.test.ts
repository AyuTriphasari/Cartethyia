/**
 * `thinking.display` on the Messages surface.
 *
 * `updates` is a beta-only value (`thinking-display-updates-2026-08-18`) that
 * asks the upstream to stream short progress updates between tool calls instead
 * of a reasoning summary.
 *
 * Two facts drive the shape of this fix, both measured rather than assumed:
 * the display value is REJECTED by the upstream when the header does not ride
 * with it, and the frames it produces are ordinary `thinking_delta` — the same
 * ones this gateway already decodes. So neither "always refuse" (the old rule,
 * which stranded a client that states the value unconditionally) nor "always
 * forward" is right: whether the value may travel is a ROUTE fact. The parser
 * keeps the caller's intent, and the codec decides — `updates` on a native
 * Anthropic request, the `summarized` summary this decoder already renders on
 * every other wire family.
 *
 * Two things stay deliberate: an explicit `omitted` is never turned into a
 * summary (that would show thinking the caller asked to hide), and a merely
 * unknown value is still refused (degrading a typo would hide it).
 */
import { describe, expect, test } from "bun:test";
import type { CanonicalRequest, ReasoningIntent } from "../../src/protocol/canonical-model";
import { canonicalToClaudeMessagesPayload } from "../../src/protocol/request/messages";
import { parseThinking } from "../../src/transport/surface/messages/parse";

const MODEL = "bansos/deepseek-v4.1-flash";

function displayOf(thinking: unknown): string | null {
  const parsed = parseThinking(thinking, MODEL, {}, 32000);
  return parsed?.display ?? null;
}

describe("thinking.display intent", () => {
  test("a beta-only updates is kept on the intent", () => {
    // The reported failure: adaptive + updates + effort was refused outright,
    // and the header form of the same request named a capability no route
    // could ever declare.
    expect(displayOf({ type: "adaptive", display: "updates" })).toBe("updates");
  });

  test("keeping the value preserves the requested thinking type", () => {
    // Only the display policy is at stake; adaptive must not become budget-era.
    const parsed = parseThinking({ type: "adaptive", display: "updates" }, MODEL, {}, 32000);
    expect(parsed?.thinking_type).toBe("adaptive");
  });

  test("an explicit omitted is still honored", () => {
    // Not inverted: `updates` asks for more thinking, so it must not be
    // rewritten to the value that hides thinking, and vice versa.
    expect(displayOf({ type: "adaptive", display: "omitted" })).toBe("omitted");
  });

  test("an explicit summarized is left alone", () => {
    expect(displayOf({ type: "adaptive", display: "summarized" })).toBe("summarized");
  });

  test("no display stays absent", () => {
    // Left to the encoder's default rather than invented here.
    expect(displayOf({ type: "adaptive" })).toBeNull();
  });

  test("a disabled intent that names updates still parses", () => {
    expect(displayOf({ type: "disabled", display: "updates" })).toBe("updates");
  });
});

function requestFor(reasoning: ReasoningIntent): CanonicalRequest {
  return {
    model: "claude-opus-5-5",
    messages: [{ role: "user", content: [{ kind: "text", text: "hi" }] }],
    reasoning,
    generation_controls: {},
    stream: false,
    source_surface: "messages",
  } as CanonicalRequest;
}

function wireDisplay(reasoning: ReasoningIntent, betaTravels: boolean): unknown {
  const payload = canonicalToClaudeMessagesPayload(requestFor(reasoning), {
    thinkingDisplayUpdates: betaTravels,
  });
  return (payload["thinking"] as Record<string, unknown> | undefined)?.["display"];
}

describe("thinking.display on the wire", () => {
  test("a native Anthropic request keeps updates", () => {
    // The adapter adds the beta header for exactly this case, so the value the
    // caller asked for reaches the upstream instead of a substitute.
    expect(wireDisplay({ thinking_type: "adaptive", display: "updates" }, true)).toBe("updates");
  });

  test("a wire family without the beta degrades it to a summary", () => {
    // Forwarding blind would be a 400 from the upstream: the value is gated.
    expect(wireDisplay({ thinking_type: "adaptive", display: "updates" }, false)).toBe(
      "summarized",
    );
  });

  test("the degradation does not touch other display values", () => {
    expect(wireDisplay({ thinking_type: "adaptive", display: "omitted" }, false)).toBe("omitted");
    expect(wireDisplay({ thinking_type: "adaptive", display: "summarized" }, false)).toBe(
      "summarized",
    );
  });

  test("an absent display still defaults on an adaptive row", () => {
    expect(wireDisplay({ thinking_type: "adaptive" }, false)).toBe("summarized");
  });

  test("a budget-era row keeps updates too when the beta travels", () => {
    expect(
      wireDisplay({ thinking_type: "enabled", budget_tokens: 4096, display: "updates" }, true),
    ).toBe("updates");
  });
});

describe("thinking budget derived from effort", () => {
  test("an enabled block without a budget is sized from the caller effort", () => {
    // The reported failure: an OpenAI-shaped caller sent `thinking.enabled`
    // with `reasoning_effort: max` and no `budget_tokens`, and parse refused
    // before the payload builder could derive one.
    const parsed = parseThinking({ type: "enabled" }, MODEL, {}, 128000, "max");
    expect(parsed?.thinking_type).toBe("enabled");
    expect(parsed?.budget_tokens).toBe(128000);
  });

  test("a minimal effort is raised to the upstream floor", () => {
    // LEVEL_TO_BUDGET.minimal is 512 and the upstream floors a thinking budget
    // at 1024, so the derived value must be raised rather than left to 400.
    const parsed = parseThinking({ type: "enabled" }, MODEL, {}, 128000, "minimal");
    expect(parsed?.budget_tokens).toBe(1024);
  });

  test("without an effort a missing budget is still refused", () => {
    // Nothing to size it from: keep the local error rather than forward a
    // request the upstream answers with `budget_tokens: Field required`.
    expect(() => parseThinking({ type: "enabled" }, MODEL, {}, 128000)).toThrow(
      /requires integer budget_tokens/,
    );
  });

  test("an explicit budget still wins over the effort", () => {
    const parsed = parseThinking(
      { type: "enabled", budget_tokens: 4096 },
      MODEL,
      {},
      128000,
      "max",
    );
    expect(parsed?.budget_tokens).toBe(4096);
  });

  test("an explicit budget above max_tokens is served, not refused", () => {
    // The payload builder raises max_tokens to fit (ensureMaxTokensForThinking),
    // so a caller budget at/over max_tokens is not a local error any more —
    // Claude Code sends 31999 with max_tokens 8192 on every budget-era turn.
    const parsed = parseThinking(
      { type: "enabled", budget_tokens: 128000 },
      MODEL,
      {},
      1024,
    );
    expect(parsed?.budget_tokens).toBe(128000);
  });
});

describe("thinking.display rejection", () => {
  test("an unknown value is still refused", () => {
    // Degrading a typo would hide the caller's mistake.
    expect(() => parseThinking({ type: "adaptive", display: "bogus" }, MODEL, {}, 32000)).toThrow(
      /must be summarized or omitted/,
    );
  });

  test("the rejection names the value the caller sent", () => {
    // An operator needs to know what arrived, not just which two are allowed.
    let message = "";
    try {
      parseThinking({ type: "adaptive", display: "bogus" }, MODEL, {}, 32000);
    } catch (error) {
      message = error instanceof Error ? error.message : "";
    }
    expect(message).toContain("bogus");
  });

  test("an unknown value is not silently coerced", () => {
    // The regression that matters: only the known beta-only value survives.
    expect(() => parseThinking({ type: "adaptive", display: "Updates" }, MODEL, {}, 32000)).toThrow();
  });
});
