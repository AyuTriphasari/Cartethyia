/**
 * An upstream 422 must fail over, not end the request.
 *
 * Live case (2026-12-01): `inferhub/gemini-4-argon` answered
 * `422 {"code":"no_provider_under_bid","error_class":"price_cap_unmet"}` when
 * the caller's price cap excluded every provider that seller could reach. The
 * request was well-formed and the verdict belonged to the route, but 422 was
 * absent from the retryable status set, so `runAttemptLoop` treated it as
 * terminal: 33 of 33 rows in 24 h were single-attempt hard failures while
 * healthy siblings sat idle.
 *
 * This drives the real attempt loop with a first member that answers 422 and a
 * second member that serves the request, so the proof is the candidates
 * actually dialed and the value returned — not a classifier assertion.
 */
import { expect, test } from "bun:test";
import { GatewayError } from "../../src/protocol/gateway-error";
import { runAttemptLoop } from "../../src/transport/dispatch/attempt-loop";
import type { RouteCandidate } from "../../src/transport/routing/route-model";
import {
  attemptCandidate as candidate,
  attemptLeaseSource,
  attemptState,
  prepareAttempt,
} from "../helpers/attempt-loop";

/** The shape inferhub returns when its price book cannot serve the request. */
function noProviderUnderBid(): GatewayError {
  return new GatewayError(
    "upstream_unprocessable",
    422,
    "no provider within your price limit can serve this model right now, but 16 provider(s) priced above it can",
    { providerCode: "no_provider_under_bid" },
    "upstream",
  );
}

async function run422ThenHealthy(): Promise<{ seen: readonly string[]; result: unknown }> {
  const previousAttempts = process.env["CARTETHYIA_ROUTE_MAX_ATTEMPTS"];
  const previousBase = process.env["CARTETHYIA_FALLBACK_RETRY_BASE_MS"];
  process.env["CARTETHYIA_ROUTE_MAX_ATTEMPTS"] = "8";
  process.env["CARTETHYIA_FALLBACK_RETRY_BASE_MS"] = "0";
  try {
    const candidates: RouteCandidate[] = [
      candidate("inferhub", "inferhub-1"),
      candidate("surp", "surp-1"),
    ];
    const seen: string[] = [];
    const result = await runAttemptLoop<string, unknown>({
      state: attemptState("req-422-failover"),
      deps: { db: {} as never },
      leaseSource: attemptLeaseSource(candidates),
      candidates,
      tenantId: "tenant-1",
      strictPoolSelection: false,
      prepare: prepareAttempt,
      attempt: async (context: { readonly candidate: RouteCandidate }) => {
        const current = context.candidate;
        seen.push(current.provider_id);
        if (current.provider_id === "inferhub") throw noProviderUnderBid();
        return "served-by-sibling";
      },
      exhaustedError: new GatewayError("accounts_unavailable", 503, "exhausted"),
    });
    return { seen, result };
  } finally {
    if (previousAttempts === undefined) delete process.env["CARTETHYIA_ROUTE_MAX_ATTEMPTS"];
    else process.env["CARTETHYIA_ROUTE_MAX_ATTEMPTS"] = previousAttempts;
    if (previousBase === undefined) delete process.env["CARTETHYIA_FALLBACK_RETRY_BASE_MS"];
    else process.env["CARTETHYIA_FALLBACK_RETRY_BASE_MS"] = previousBase;
  }
}

test("a 422 from the first combo member walks to the next member", async () => {
  const { seen, result } = await run422ThenHealthy();
  // Both members dialed, in declared order: the 422 did not end the request.
  expect(seen).toEqual(["inferhub", "surp"]);
  expect(result).toBe("served-by-sibling");
});

test("a 422 leaves the account healthy, so the next request tries it first again", () => {
  // Failover only: a price-cap refusal is a verdict on the route, not on the
  // credential. Cooling the account here would take a healthy key out of
  // rotation for every model it serves.
  const policy = ((): { retryable: boolean; mutatesAccount: boolean } => {
    // Imported lazily so the classifier stays the single source of truth.
    const { classifyUpstreamFailure } = require("../../src/protocol/failure-classify");
    return classifyUpstreamFailure(noProviderUnderBid());
  })();
  expect(policy.retryable).toBe(true);
  expect(policy.mutatesAccount).toBe(false);
});
