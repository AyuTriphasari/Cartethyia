// Free-pi adapter.
//
// OpenAI-completions wire with a JWT bearer. The model catalog is
// server-driven (`GET /client-version`); dispatch posts to
// `/v1/chat/completions` and translates the OpenAI-style SSE stream into
// canonical events.

import { randomUUID } from "node:crypto";
import type {
  CanonicalEvent,
  CanonicalRequest,
  CanonicalStopReason,
} from "../../../protocol/canonical-model";
import { GatewayError } from "../../../protocol/gateway-error";
import {
  assertWireFamily,
  readCredentialSecret,
  type ProviderAdapter,
  type ProviderDispatchContext,
  type ProviderDispatchTarget,
  type ProviderId,
} from "../../provider-contracts";
import {
  mapUpstreamHttpError,
} from "../../../protocol/upstream-errors";
import { abortGatewayError, createUpstreamDeadlineLifecycle } from "../../operations/upstream-deadline";
import { mapChatFinishReason } from "../shared/cli-client-kit";
import { usageFromProvider } from "../../provider-usage";
import { buildFreepiChatBody, parseFreepiSse, throwFreepiUpstreamError } from "./freepi-protocol";
import { buildFreepiHeaders } from "./freepi-protocol";
import { FreepiAdGate, freepiAdsPausedError, isFreepiAdsRequiredError } from "./freepi-ads";
import {
  FreepiSessionRegistry,
  freepiSessionOwner,
  isFreepiSessionOwnershipError,
  rebaseFreepiRequest,
  withFreshFreepiAffinity,
  type FreepiSessionOwner,
} from "./freepi-session";
import {
  FREEPI_BASE_URL,
  FREEPI_CHAT_PATH,
  FREEPI_PROVIDER_ID,
} from "./freepi-realm";

interface FreepiAdapterOptions {
  readonly providerId?: string;
  readonly fetch?: typeof fetch;
}

export class FreepiAdapter implements ProviderAdapter {
  readonly provider_id: ProviderId;
  private readonly fetchFn: typeof fetch;
  /**
   * One ad-registered session per (credential, account, model, affinity).
   * A changed affinity is a fresh session by construction: free-pi binds
   * native tool_call ids to the session that opened them, and reusing a
   * session across conversations/accounts is what answers "does not belong
   * to this session".
   */
  readonly #sessions = new FreepiSessionRegistry();

  /**
   * Ad gate. free-pi refuses free completions with `ads_required` until the
   * account has *shown* an ad recently, so the gate is paid per turn rather
   * than once per process (see freepi-ads.ts for the measurement).
   */
  readonly #ads: FreepiAdGate;

  constructor(options: FreepiAdapterOptions = {}) {
    this.provider_id = (options.providerId ?? FREEPI_PROVIDER_ID) as ProviderId;
    this.fetchFn = options.fetch ?? globalThis.fetch;
    this.#ads = new FreepiAdGate();
  }

  /** Session id for this owner; a fresh owner mints one, an existing one reuses it. */
  #ensureSession(owner: FreepiSessionOwner): string {
    return this.#sessions.get(owner).sessionId;
  }

  /** Shows the turn's ad and returns the token the chat wire carries. */
  async #adToken(
    secret: string,
    owner: FreepiSessionOwner,
    sessionId: string,
    turnId: string,
    outboundFetch: typeof fetch,
    force = false,
  ): Promise<string | undefined> {
    try {
      return await this.#ads.ensure({
        key: owner.key,
        jwt: secret,
        sessionId,
        turnId,
        fetch: outboundFetch,
        force,
      });
    } catch {
      // The ad surface is best-effort: the upstream is the only authority on
      // whether the gate is satisfied, and a failed ad must not fail the turn.
      return undefined;
    }
  }

  async *dispatch(
    request: CanonicalRequest,
    candidate: ProviderDispatchTarget,
    context: ProviderDispatchContext,
  ): AsyncIterable<CanonicalEvent> {
    if (candidate.wire_family !== "chat") {
      assertWireFamily(candidate, "chat", "freepi");
    }
    const secret = readCredentialSecret(context.credential, "Free-pi credential is required");
    const modelId = candidate.model_id || request.model;
    const outboundFetch =
      (context.outbound_fetch as unknown as typeof fetch | undefined) ?? this.fetchFn;
    const owner = freepiSessionOwner({ secret, context, request, modelId });
    const url = `${FREEPI_BASE_URL}${FREEPI_CHAT_PATH}`;

    // Up to three attempts: a connection-bound refusal rotates the session and
    // rebases the transcript (dropping native tool_call ids the fresh session
    // never saw); an ad-gate refusal shows a fresh ad and replays the same turn.
    // Each of those may happen once; anything after that is terminal.
    let activeRequest = request;
    let activeOwner = owner;
    let rotatedForOwnership = false;
    let retriedForAds = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const sessionId = this.#ensureSession(activeOwner);
      const turnId = randomUUID();
      const body = buildFreepiChatBody(modelId, activeRequest, candidate.output_limit ?? undefined);
      const lifecycle = createUpstreamDeadlineLifecycle(context);
      let events: CanonicalEvent[] = [];
      try {
        const adToken = await this.#adToken(secret, activeOwner, sessionId, turnId, outboundFetch, retriedForAds);
        const response = await outboundFetch(url, {
          method: "POST",
          headers: buildFreepiHeaders(secret, true, sessionId, {
            turnId,
            ...(adToken === undefined ? {} : { adToken }),
          }),
          body: JSON.stringify(body),
          signal: lifecycle.signal,
        });
        if (!response.ok) throw await mapUpstreamHttpError(response, this.provider_id);
        if (!response.body) {
          throw new GatewayError("platform_unavailable", 502, "Free-pi returned empty body (request {requestId}). The upstream came back empty-handed — retry 🌙", {}, "upstream");
        }
        lifecycle.release();
        // Buffered until the stream proves it carries no session-ownership
        // refusal: an SSE 200 `{"error":{...}}` can arrive after the first
        // delta, and yielding events before that would make a retry replay
        // half an answer to the client. Free-pi turns are short; correctness
        // of the tool loop wins over one RTT of time-to-first-token.
        events = [];
        for await (const event of this.#events(
          response.body as ReadableStream<Uint8Array>,
          request.model,
          `${modelId}:${activeOwner.affinity ?? "fresh"}`,
        )) {
          events.push(event);
        }
      } catch (err: unknown) {
        const abortError = abortGatewayError(lifecycle, err, context.abort_signal);
        if (abortError) throw abortError;
        if (!rotatedForOwnership && isFreepiSessionOwnershipError(err)) {
          const rebased = rebaseFreepiRequest(request);
          // A fresh affinity = a fresh session by construction. The old
          // owner's session is dropped so it can never be reused by a later
          // turn that still carries the stale tool_call ids.
          this.#sessions.rotate(owner);
          this.#ads.forget(owner.key);
          activeRequest = rebased;
          activeOwner = withFreshFreepiAffinity(owner);
          rotatedForOwnership = true;
          lifecycle.release();
          continue;
        }
        if (isFreepiAdsRequiredError(err)) {
          if (!retriedForAds) {
            // The account's ad window lapsed (or the last impression was never
            // counted). Show one now — bypassing the reuse window — and replay
            // the same turn on the same session.
            retriedForAds = true;
            lifecycle.release();
            continue;
          }
          // The gate is still closed with an ad in hand: answer with the
          // gateway's own verdict, never the upstream's ad-nag copy.
          throw freepiAdsPausedError(err);
        }
        throw err;
      } finally {
        lifecycle.release();
      }
      yield* events;
      return;
    }
    throw new GatewayError("upstream_conflict", 409, "Free-pi still refused the session after a rebase (request {requestId}). Resend the complete conversation 🔌", { providerId: this.provider_id }, "upstream");
  }

  async *#events(
    body: ReadableStream<Uint8Array>,
    requestModel: string,
    sessionId?: string,
  ): AsyncIterable<CanonicalEvent> {
    let seq = 1;
    yield { type: "response_start", sequence_number: seq++, model: requestModel } as CanonicalEvent;
    let stopReason: CanonicalStopReason = "stop";
    let usage: Record<string, unknown> | undefined;
    const toolCallIds = new Map<string, string>();
    const announced = new Set<string>();

    for await (const frame of parseFreepiSse(body)) {
      if (frame.event === "done") {
        const data = frame.data as { finish_reason?: unknown };
        if (typeof data.finish_reason === "string") {
          stopReason = mapChatFinishReason(data.finish_reason) ?? "stop";
        }
        continue;
      }
      if (typeof frame.data !== "object" || frame.data === null) continue;
      const record = frame.data as Record<string, unknown>;

      // Upstream error payloads can be HTTP 200 `{"error":{...}}`.
      if (record["error"] !== undefined && typeof record["error"] === "object") {
        const nested = record["error"] as Record<string, unknown>;
        throwFreepiUpstreamError(nested["code"], nested["message"]);
      }
      if (record["code"] !== undefined) {
        throwFreepiUpstreamError(record["code"], record["message"]);
      }

      const choices = Array.isArray(record["choices"]) ? (record["choices"] as Record<string, unknown>[]) : [];
      const choice = choices[0];
      if (!choice) continue;
      const delta = choice["delta"] as Record<string, unknown> | undefined;
      if (!delta) continue;

      const text = delta["content"];
      if (typeof text === "string" && text.length > 0) {
        yield {
          type: "content_delta",
          sequence_number: seq++,
          content: { kind: "text", text },
        } as CanonicalEvent;
      }
      const reasoning = delta["reasoning_content"];
      if (typeof reasoning === "string" && reasoning.length > 0) {
        yield {
          type: "content_delta",
          sequence_number: seq++,
          content: { kind: "reasoning", payload: null, summary: reasoning },
        } as CanonicalEvent;
      }
      yield* this.#toolCallDeltas(delta["tool_calls"], announced, toolCallIds, () => seq++);
      if (typeof choice["finish_reason"] === "string" && choice["finish_reason"] !== null) {
        stopReason = mapChatFinishReason(String(choice["finish_reason"])) ?? "stop";
      }
      const u = record["usage"];
      if (typeof u === "object" && u !== null) usage = u as Record<string, unknown>;
    }

    const assessed = usage === undefined ? undefined : usageFromProvider(usage);
    if (assessed !== undefined) {
      yield { type: "usage", sequence_number: seq++, usage: assessed } as unknown as CanonicalEvent;
    }
    yield {
      type: "terminal",
      sequence_number: seq,
      state: "complete",
      stop_reason: stopReason,
      ...(assessed === undefined ? {} : { usage: assessed }),
      ...(sessionId !== undefined ? { prompt_cache_key: sessionId } : {}),
    } as unknown as CanonicalEvent;
  }

  /**
   * Emits canonical tool-call deltas from one OpenAI `tool_calls` array.
   *
   * The upstream spreads one call over many frames: the first carries id and
   * name, the middle ones carry `arguments` as successive JSON fragments with
   * an empty id, and the last repeats the id with no arguments. Grouping by
   * `index` ties them together — the id is absent exactly when the arguments
   * are present, so keying on id would drop every fragment.
   */
  async *#toolCallDeltas(
    raw: unknown,
    announced: Set<string>,
    toolCallIds: Map<string, string>,
    nextSeq: () => number,
  ): AsyncIterable<CanonicalEvent> {
    if (!Array.isArray(raw)) return;
    for (const entry of raw) {
      if (typeof entry !== "object" || entry === null) continue;
      const call = entry as Record<string, unknown>;
      const fn = call["function"];
      const fnRecord = typeof fn === "object" && fn !== null ? (fn as Record<string, unknown>) : undefined;
      const name = typeof fnRecord?.["name"] === "string" ? (fnRecord["name"] as string) : undefined;
      const args = typeof fnRecord?.["arguments"] === "string" ? (fnRecord["arguments"] as string) : "";
      const declaredId = typeof call["id"] === "string" ? call["id"] : "";
      const index = typeof call["index"] === "number" ? call["index"] : 0;
      const slot = `idx:${index}`;

      if (declaredId.length > 0) {
        toolCallIds.set(slot, declaredId);
        if (announced.has(declaredId)) continue;
        announced.add(declaredId);
        yield {
          type: "tool_call_delta",
          sequence_number: nextSeq(),
          call_id: declaredId,
          name: name ?? "",
          arguments_delta: "",
        } as CanonicalEvent;
        if (args.length === 0) continue;
      }

      if (args.length === 0) continue;
      const id = toolCallIds.get(slot);
      if (id === undefined) continue;
      yield {
        type: "tool_call_delta",
        sequence_number: nextSeq(),
        call_id: id,
        arguments_delta: args,
      } as CanonicalEvent;
    }
  }
}

/** Adapter for the international free-pi deployment. */
export function createFreepiAdapter(options: FreepiAdapterOptions = {}): ProviderAdapter {
  return new FreepiAdapter({ ...options, providerId: FREEPI_PROVIDER_ID });
}
