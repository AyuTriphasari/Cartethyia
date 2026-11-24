/**
 * Free-pi ad gate.
 *
 * free-pi pauses free completions with `403 {code:"ads_required"}` until the
 * account has shown an ad recently. Measured live 2026-11-24: four accounts
 * whose last impression was two days old refused the very first chat, and each
 * one answered `200` immediately after one `/ads/next` + `/ads/impression`
 * pair. The gate is therefore per turn, not per process.
 */
import { describe, expect, test } from "bun:test";
import { FreepiAdapter } from "../../src/providers/integrations/freepi/freepi";
import { FreepiAdGate, isFreepiAdsRequiredError } from "../../src/providers/integrations/freepi/freepi-ads";
import { buildFreepiHeaders } from "../../src/providers/integrations/freepi/freepi-protocol";
import { classifyAccountError } from "../../src/providers/operations/account-error-classification";
import { GatewayError } from "../../src/protocol/gateway-error";
import type { CanonicalRequest } from "../../src/protocol/canonical-model";
import type { ProviderDispatchContext, ProviderDispatchTarget } from "../../src/providers/provider-contracts";

function baseRequest(overrides: Partial<CanonicalRequest> = {}): CanonicalRequest {
  return {
    model: "glm-5.3-flash",
    messages: [{ role: "user", content: [{ kind: "text", text: "hello there, this is a long enough opening prompt for affinity" }] }],
    stream: true,
    generation_controls: {},
    source_surface: "chat",
    ...overrides,
  };
}

function context(input: { readonly fetch?: typeof fetch; readonly accountId?: string }): ProviderDispatchContext {
  return {
    credential: {
      provider_id: "freepi" as ProviderDispatchContext["credential"]["provider_id"],
      account_id: input.accountId ?? "acct-1",
      credential_kind: "oauth",
      secret: new TextEncoder().encode("jwt-1"),
    },
    deadline: Date.now() + 30_000,
    abort_signal: new AbortController().signal,
    ...(input.fetch === undefined ? {} : { outbound_fetch: input.fetch as unknown as ProviderDispatchContext["outbound_fetch"] }),
  };
}

const candidate: ProviderDispatchTarget = {
  provider_id: "freepi" as ProviderDispatchTarget["provider_id"],
  model_id: "glm-5.3-flash",
  wire_family: "chat",
  endpoint_path: "/v1/chat/completions",
  capabilities: {},
};

function sse(...frames: unknown[]): ReadableStream<Uint8Array> {
  const text = frames
    .map((frame) => (typeof frame === "string" ? `data: ${frame}\n\n` : `data: ${JSON.stringify(frame)}\n\n`))
    .join("") + "data: [DONE]\n\n";
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

/** Records every wire call; `chat` decides what the completions endpoint answers. */
function recorder(chat: (call: number, headers: Record<string, string>) => Response) {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
  let chatCalls = 0;
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url,
      method: init?.method ?? "GET",
      headers,
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    });
    if (url.includes("/ads/next")) {
      return new Response(JSON.stringify({ ad_id: "ad-1", click_token: "click-1", creative: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/ads/impression")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    }
    chatCalls += 1;
    return chat(chatCalls, headers);
  }) as unknown as typeof fetch;
  return { fetcher, calls, chatCalls: () => chatCalls };
}

async function drain(adapter: FreepiAdapter, fetcher: typeof fetch): Promise<string> {
  let text = "";
  for await (const event of adapter.dispatch(baseRequest(), candidate, context({ fetch: fetcher }))) {
    if (event.type === "content_delta" && event.content.kind === "text") text += event.content.text;
  }
  return text;
}

describe("Free-pi ad gate", () => {
  test("an ads_required refusal shows an ad and replays the same turn", async () => {
    const rec = recorder((call) =>
      call === 1
        ? new Response(
            JSON.stringify({ code: "ads_required", message: "Ads aren't showing for this account, so free completions are paused." }),
            { status: 403, headers: { "content-type": "application/json" } },
          )
        : new Response(sse({ choices: [{ delta: { content: "PONG" }, finish_reason: "stop" }] }), {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
    );
    const adapter = new FreepiAdapter({ fetch: rec.fetcher });
    const text = await drain(adapter, rec.fetcher);

    expect(text).toBe("PONG");
    expect(rec.chatCalls()).toBe(2);
    const ads = rec.calls.filter((call) => call.url.includes("/ads/"));
    expect(ads.some((call) => call.url.includes("/ads/next"))).toBe(true);
    expect(ads.some((call) => call.url.includes("/ads/impression"))).toBe(true);
    // The replayed turn carries the rendered ad's token and a turn id.
    const chatHeaders = rec.calls.filter((call) => call.url.includes("/v1/chat/completions")).map((call) => call.headers);
    expect(chatHeaders[1]?.["x-freepi-ad-token"]).toBe("click-1");
    expect(chatHeaders[1]?.["x-turn-id"]).toBeString();
    // Both the ad and the completion share the turn id.
    const adNext = rec.calls.find((call) => call.url.includes("/ads/next"));
    expect(adNext?.headers["x-turn-id"]).toBe(chatHeaders[0]?.["x-turn-id"]);
  });

  test("the ad impression is reused inside the window instead of paid per turn", async () => {
    const rec = recorder(() =>
      new Response(sse({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    );
    const adapter = new FreepiAdapter({ fetch: rec.fetcher });
    await drain(adapter, rec.fetcher);
    await drain(adapter, rec.fetcher);

    const adNext = rec.calls.filter((call) => call.url.includes("/ads/next"));
    expect(adNext.length).toBe(1);
    expect(rec.chatCalls()).toBe(2);
  });

  test("a second ads_required refusal is terminal, not an infinite retry", async () => {
    const rec = recorder(() =>
      new Response(JSON.stringify({ code: "ads_required", message: "ads paused" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      }),
    );
    const adapter = new FreepiAdapter({ fetch: rec.fetcher });
    let thrown: unknown;
    try {
      for await (const _ of adapter.dispatch(baseRequest(), candidate, context({ fetch: rec.fetcher }))) { /* drain */ }
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(GatewayError);
    expect(isFreepiAdsRequiredError(thrown)).toBe(true);
    expect(rec.chatCalls()).toBe(2);
    // The client never sees free-pi's ad-nag copy ("ads pay for it", "npx
    // free-pi-cli@latest"): the gate is answered with the gateway's own line.
    const message = (thrown as GatewayError).message;
    expect(message).not.toContain("npx");
    expect(message).not.toContain("ads pay for it");
    expect(message).toContain("free lane");
  });

  test("the gate caches per owner and refreshes when forced", async () => {
    const rec = recorder(() =>
      new Response(sse({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    );
    const gate = new FreepiAdGate();
    const base = { key: "owner-1", jwt: "jwt-1", sessionId: "sess-1", turnId: "turn-1", fetch: rec.fetcher };
    expect(await gate.ensure(base)).toBe("click-1");
    expect(await gate.ensure({ ...base, turnId: "turn-2" })).toBe("click-1");
    expect(rec.calls.filter((call) => call.url.includes("/ads/next")).length).toBe(1);
    await gate.ensure({ ...base, turnId: "turn-3", force: true });
    expect(rec.calls.filter((call) => call.url.includes("/ads/next")).length).toBe(2);
    gate.forget("owner-1");
    expect(gate.size).toBe(0);
  });

  test("an ad pause classifies as a short transient cooldown, not an auth verdict", () => {
    const error = new GatewayError("platform_unavailable", 502, "Ads aren't showing for this account", {
      upstreamCode: "ads_required",
      providerCode: "ads_required",
      raw: JSON.stringify({ code: "ads_required" }),
    }, "upstream");
    const verdict = classifyAccountError(error, {
      providerId: "freepi",
      origin: "upstream",
      scope: "account",
      statusCode: 403,
      credentialEvidence: true,
      providerCode: "ads_required",
    });
    expect(verdict.category).toBe("rate_limit_transient");
    expect(verdict.status).toBe("cooldown");
    expect(verdict.cooldownMs).toBeLessThanOrEqual(30_000);
  });
});

describe("Free-pi ad headers", () => {
  test("the chat wire carries the turn id and ad token, the ad wire only the turn id", () => {
    const chat = buildFreepiHeaders("jwt", true, "sess", { turnId: "turn", adToken: "click" });
    expect(chat["x-turn-id"]).toBe("turn");
    expect(chat["x-freepi-ad-token"]).toBe("click");
    const ad = buildFreepiHeaders("jwt", false, "sess", { turnId: "turn" });
    expect(ad["x-turn-id"]).toBe("turn");
    expect(ad["x-freepi-ad-token"]).toBeUndefined();
  });
});
