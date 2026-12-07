/**
 * `thinking.type` aliases on the Messages surface.
 *
 * The anthropic wire defines exactly `enabled` / `adaptive` / `disabled`, and
 * the parser used to answer every other spelling with a local 400 —
 * `Messages thinking.type must be enabled, adaptive, or disabled`. Clients that
 * learned reasoning from another vendor send `auto`, `on`, `off`, `none`, a
 * boolean, or the whole policy as a bare string, and they all failed at parse,
 * in under a second, before any provider was dialed (live: callers on
 * `claude-opus-5-5`, 22 requests in 55s).
 *
 * So the aliases fold onto the three wire values, `auto` (and a blank or
 * unknown type) picks the shape the model generation can speak, and an unsized
 * auto block is given the wire floor. An explicitly stated `enabled` with no
 * size and no effort still errors: that caller can be told what to add.
 */
import { describe, expect, test } from "bun:test";
import { parseThinking } from "../../src/transport/surface/messages/parse";

const BUDGET_ERA_MODEL = "claude/claude-sonnet-4-5";
const ADAPTIVE_MODEL = "claude/claude-opus-5-5";

describe("thinking.type aliases", () => {
  test("auto parses instead of failing", () => {
    const parsed = parseThinking({ type: "auto" }, BUDGET_ERA_MODEL, {}, 32000);
    expect(parsed?.thinking_type).toBe("enabled");
    expect(parsed?.budget_tokens).toBe(1024);
  });

  test("auto rides the adaptive shape on an adaptive-era generation", () => {
    // 4.7+ only speaks `type: "adaptive"`; enabled would be rejected upstream.
    const parsed = parseThinking({ type: "auto" }, "some/model", { modelGeneration: "5" }, 32000);
    expect(parsed?.thinking_type).toBe("adaptive");
  });

  test("auto on a provider-prefixed 5-series name parses too", () => {
    // `claude/claude-opus-5-5` carries no parseable generation, so auto falls
    // back to the budget shape; the payload builder re-derives adaptive from
    // the model definition, so the request is still served.
    expect(parseThinking({ type: "auto" }, ADAPTIVE_MODEL, {}, 32000)?.thinking_type).toBe(
      "enabled",
    );
  });

  test("on and true enable thinking", () => {
    expect(parseThinking({ type: "on" }, BUDGET_ERA_MODEL, {}, 32000)?.thinking_type).toBe("enabled");
    expect(parseThinking({ type: true }, BUDGET_ERA_MODEL, {}, 32000)?.thinking_type).toBe("enabled");
  });

  test("off, none and false disable thinking", () => {
    for (const type of ["off", "none", "false", false, 0]) {
      const parsed = parseThinking({ type }, BUDGET_ERA_MODEL, {}, 32000);
      expect(parsed?.thinking_type).toBe("disabled");
    }
  });

  test("the policy is accepted as a bare string", () => {
    // `thinking: "auto"` instead of `thinking: { type: "auto" }`.
    expect(parseThinking("auto", BUDGET_ERA_MODEL, {}, 32000)?.thinking_type).toBe("enabled");
    expect(parseThinking("off", BUDGET_ERA_MODEL, {}, 32000)?.thinking_type).toBe("disabled");
  });

  test("a blank or unknown type still enables thinking", () => {
    // The block itself is the request; the spelling is not worth a 400.
    expect(parseThinking({}, BUDGET_ERA_MODEL, {}, 32000)?.thinking_type).toBe("enabled");
    expect(parseThinking({ type: "banana" }, BUDGET_ERA_MODEL, {}, 32000)?.thinking_type).toBe(
      "enabled",
    );
  });

  test("a caller budget still wins over the default", () => {
    const parsed = parseThinking({ type: "auto", budget_tokens: 4096 }, BUDGET_ERA_MODEL, {}, 32000);
    expect(parsed?.budget_tokens).toBe(4096);
  });

  test("an alias spelling is case and whitespace insensitive", () => {
    expect(parseThinking({ type: " OFF " }, BUDGET_ERA_MODEL, {}, 32000)?.thinking_type).toBe(
      "disabled",
    );
  });
});

describe("explicitly stated thinking types keep their contract", () => {
  test("an enabled block with no size and no effort is still refused", () => {
    // Unchanged: the caller named the mode, so it can be told what is missing.
    expect(() => parseThinking({ type: "enabled" }, BUDGET_ERA_MODEL, {}, 32000)).toThrow(
      /requires integer budget_tokens/,
    );
  });

  test("an explicit enabled on an adaptive-era generation is served", () => {
    // Not refused: the payload builder re-shapes it to adaptive and drops the
    // budget, so the local 400 only cost a round-trip.
    const parsed = parseThinking(
      { type: "enabled", budget_tokens: 2048 },
      "some/model",
      { modelGeneration: "5" },
      32000,
    );
    expect(parsed?.thinking_type).toBe("enabled");
    expect(parsed?.budget_tokens).toBe(2048);
  });
});
