// Free-pi ad gate.
//
// free-pi is ad-supported: the backend refuses free completions with
// `403 {code:"ads_required"}` once the account has not *shown* an ad recently,
// regardless of credits or quota. Measured live 2026-11-24: four accounts whose
// last impression was two days old answered `ads_required` on the very first
// chat, and each one flipped to `200` immediately after one `/ads/next` +
// `/ads/impression` pair. The gate is account-scoped (a fresh session on a
// gated account still fails) and time-scoped (it re-arms as the last
// impression ages), so paying it once per process — which is what this adapter
// used to do — leaves every account gated a few minutes into the process's
// life and answers `ads_required` forever after.
//
// The client (free-pi-cli 0.6.27) renders a banner per user turn and every
// fifth turn inline, then sends the rendered ad's `click_token` as
// `x-freepi-ad-token` on the next provider request. This gate reproduces that
// per turn with a short reuse window, so a burst of turns does not spend one
// ad request each.
import { GatewayError } from "../../../protocol/gateway-error";
import {
  FREEPI_AD_IMPRESSION_PATH,
  FREEPI_AD_IMPRESSION_TTL_MS,
  FREEPI_AD_NEXT_PATH,
  FREEPI_BASE_URL,
  FREEPI_PROVIDER_ID,
} from "./freepi-realm";
import { buildFreepiHeaders } from "./freepi-protocol";

/** Ad surfaces the client pays: a banner first, inline as the fallback. */
const AD_SLOTS = ["banner", "inline"] as const;

interface CachedImpression {
  readonly clickToken: string;
  readonly at: number;
}

export interface FreepiAdGateRequest {
  /** Session/owner key the impression is cached under. */
  readonly key: string;
  readonly jwt: string;
  readonly sessionId: string;
  /** Turn id correlating `/ads/next` with the chat request it pays for. */
  readonly turnId: string;
  readonly fetch: typeof fetch;
  /** Ignore the reuse window and show an ad now (self-heal after a refusal). */
  readonly force?: boolean;
}

/**
 * Shows ads for a free-pi account and hands back the token the chat wire
 * carries. Best-effort by design: a failed ad surface must not fail the turn —
 * the upstream is the only authority on whether the gate is satisfied.
 */
export class FreepiAdGate {
  readonly #impressions = new Map<string, CachedImpression>();
  readonly #ttlMs: number;

  constructor(options: { ttlMs?: number } = {}) {
    this.#ttlMs = options.ttlMs ?? FREEPI_AD_IMPRESSION_TTL_MS;
  }

  /** Token for this turn, refreshing the impression when it has aged out. */
  async ensure(request: FreepiAdGateRequest): Promise<string | undefined> {
    const cached = this.#impressions.get(request.key);
    if (!request.force && cached !== undefined && Date.now() - cached.at < this.#ttlMs) {
      return cached.clickToken;
    }
    const token = await this.#showAd(request);
    if (token !== undefined) {
      this.#impressions.set(request.key, { clickToken: token, at: Date.now() });
      return token;
    }
    // A stale token still beats none: the upstream may serve the turn and the
    // next dispatch will try again.
    return cached?.clickToken;
  }

  /** Drops one owner's impression (session rotation invalidates it). */
  forget(key: string): void {
    this.#impressions.delete(key);
  }

  /** Test seam. */
  get size(): number {
    return this.#impressions.size;
  }

  async #showAd(request: FreepiAdGateRequest): Promise<string | undefined> {
    for (const slot of AD_SLOTS) {
      try {
        const next = await request.fetch(new URL(`${FREEPI_AD_NEXT_PATH}?slot=${slot}`, FREEPI_BASE_URL), {
          method: "GET",
          headers: buildFreepiHeaders(request.jwt, false, request.sessionId, { turnId: request.turnId }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!next.ok || next.status === 204) continue;
        const ad = (await next.json()) as Record<string, unknown>;
        const adId = ad["ad_id"];
        const clickToken = ad["click_token"];
        if (typeof adId !== "string" || typeof clickToken !== "string") continue;
        const impression = await request.fetch(new URL(FREEPI_AD_IMPRESSION_PATH, FREEPI_BASE_URL), {
          method: "POST",
          headers: buildFreepiHeaders(request.jwt, false, request.sessionId),
          body: JSON.stringify({ ad_id: adId, click_token: clickToken, imp_fired: true }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!impression.ok) continue;
        return clickToken;
      } catch {
        // Try the next slot; the caller keeps its cached token.
      }
    }
    return undefined;
  }
}

/**
 * True when the upstream paused free completions until an ad is shown. The
 * refusal arrives as HTTP 403 `{code:"ads_required"}` (and, on the SSE path,
 * as a 200 error frame), so both the mapped code and the raw body are checked.
 */
export function isFreepiAdsRequiredError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const details = (error as Error & { details?: Readonly<Record<string, unknown>> }).details;
  const code = typeof details?.["upstreamCode"] === "string" ? details["upstreamCode"] : "";
  const raw = typeof details?.["raw"] === "string" ? details["raw"] : "";
  return code === "ads_required" || `${error.message} ${raw}`.includes("ads_required");
}

/**
 * The client-facing verdict for a gate we could not pay.
 *
 * The upstream's own copy tells the caller to run `npx free-pi-cli@latest` and
 * explains that ads pay for the product. That is free-pi's advertising nag, not
 * an answer, and it is wrong for a caller talking to this gateway — so the
 * message is replaced while the original body rides in `details.raw` and
 * `providerCode` keeps the account classifier on the ads arm.
 */
export function freepiAdsPausedError(original: unknown): GatewayError {
  const raw = (original as Error & { details?: Readonly<Record<string, unknown>> })?.details?.["raw"];
  return new GatewayError(
    "platform_unavailable",
    503,
    "Free-pi paused this account's free lane and the ad could not be served (request {requestId}). Retrying will request another ad. 🔁",
    {
      providerId: FREEPI_PROVIDER_ID,
      providerCode: "ads_required",
      upstream_code: "ads_required",
      ...(typeof raw === "string" ? { raw } : {}),
    },
    "upstream",
  );
}
