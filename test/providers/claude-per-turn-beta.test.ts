/**
 * The Claude Code per-turn / mid-conversation beta family.
 *
 * Current Claude Code builds send `anthropic-beta: per-turn-control-2026-07-01`
 * (and its siblings) on every agent turn to gate an `output_config` carried on
 * a `role: "system"` message. The name was absent from the alias table, so
 * negotiation rejected it and the caller got a local
 * `capability_unsupported: anthropic-beta:per-turn-control-2026-07-01` before
 * any provider was dialed — 188 requests in six hours.
 */
import { describe, expect, test } from "bun:test";
import { negotiateAnthropicBetas } from "../../src/providers/integrations/claude/claude-betas";

const FAMILY = [
  "per-turn-control-2026-07-01",
  "per-message-effort-2026-07-01",
  "mid-conversation-output-config-2026-07-01",
  "mid-conversation-effort-2026-08-01",
  "mid-conversation-tool-changes-2026-07-01",
  "timing-2026-09-09",
  "afk-mode-2026-01-31",
];

describe("claude client-control betas", () => {
  test("the whole family is accepted on the claude provider", () => {
    const result = negotiateAnthropicBetas(FAMILY.join(","), {
      target_provider: "claude",
      credential_kind: "api_key",
    });
    expect(result.accepted).toEqual(FAMILY);
    expect(result.rejected).toHaveLength(0);
  });

  test("the family still rides OAuth traffic", () => {
    const result = negotiateAnthropicBetas("per-turn-control-2026-07-01", {
      target_provider: "claude",
      credential_kind: "oauth",
    });
    expect(result.accepted).toContain("per-turn-control-2026-07-01");
  });

  test("another provider's route keeps the reject unless it declares it", () => {
    const result = negotiateAnthropicBetas("per-turn-control-2026-07-01", {
      target_provider: "some-reseller",
      credential_kind: "api_key",
      capabilities: {},
    });
    expect(result.rejected.map((entry) => entry.beta)).toEqual(["per-turn-control-2026-07-01"]);
  });

  test("a reseller that declares the exact name is accepted", () => {
    const result = negotiateAnthropicBetas("per-turn-control-2026-07-01", {
      target_provider: "some-reseller",
      credential_kind: "api_key",
      capabilities: { "per-turn-control-2026-07-01": true },
    });
    expect(result.accepted).toContain("per-turn-control-2026-07-01");
  });

  test("an unknown beta on the claude provider is dropped, not refused", () => {
    // Measured on the live API: an unmodelled value is answered with its own
    // 400, so forwarding it costs the whole request. Dropping it still answers
    // the turn, and the caller sees it in `dropped`.
    const result = negotiateAnthropicBetas("some-brand-new-2026-10-01", {
      target_provider: "claude",
      credential_kind: "api_key",
      capabilities: {},
    });
    expect(result.dropped).toContain("some-brand-new-2026-10-01");
    expect(result.rejected).toHaveLength(0);
    expect(result.header).toBeUndefined();
  });

  test("a known beta still rides and an unknown neighbour is only dropped", () => {
    const result = negotiateAnthropicBetas("claude-code-20250219,zzz-alpha-1", {
      target_provider: "claude",
      credential_kind: "api_key",
      capabilities: {},
    });
    expect(result.accepted).toEqual(["claude-code-20250219"]);
    expect(result.dropped).toEqual(["zzz-alpha-1"]);
    expect(result.header).toBe("claude-code-20250219");
  });

  test("one unmodelled name does not drop a known neighbour", () => {
    // Dispatch must never be all-or-nothing on a header the upstream validates
    // value by value.
    const result = negotiateAnthropicBetas("zzz-alpha-1,interleaved-thinking-2025-05-14", {
      target_provider: "claude",
      credential_kind: "oauth",
      capabilities: {},
    });
    expect(result.accepted).toContain("interleaved-thinking-2025-05-14");
    expect(result.header).not.toContain("zzz-alpha-1");
  });

  test("display-updates is accepted on a native Anthropic target", () => {
    // The value streams ordinary `thinking_delta` frames — the decoder already
    // reads them — so refusing the beta only stranded clients that state it.
    const result = negotiateAnthropicBetas("thinking-display-updates-2026-08-18", {
      target_provider: "claude",
      credential_kind: "oauth",
      capabilities: {},
    });
    expect(result.accepted).toContain("thinking-display-updates-2026-08-18");
  });

  test("display-updates still needs a declaration off the Anthropic wire", () => {
    // Every other integration hardcodes a beta header that does not name it,
    // so the upstream would see the value without its gate.
    const result = negotiateAnthropicBetas("thinking-display-updates-2026-08-18", {
      target_provider: "some-reseller",
      credential_kind: "api_key",
      capabilities: {},
    });
    expect(result.rejected.map((entry) => entry.beta)).toEqual([
      "thinking-display-updates-2026-08-18",
    ]);
  });

  test("a route that declares display-updates false keeps refusing it", () => {
    const result = negotiateAnthropicBetas("thinking-display-updates-2026-08-18", {
      target_provider: "claude",
      credential_kind: "api_key",
      capabilities: { thinking_display_updates: false },
    });
    expect(result.rejected.map((entry) => entry.beta)).toEqual([
      "thinking-display-updates-2026-08-18",
    ]);
  });
});
