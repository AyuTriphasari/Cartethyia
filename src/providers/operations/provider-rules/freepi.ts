import type {
  AccountErrorRule,
} from "../account-error-contracts";

/**
 * free-pi pauses free completions until the account shows an ad.
 *
 * The refusal is `403 {code:"ads_required"}` with the message "Ads aren't
 * showing for this account, so free completions are paused". It is not a
 * credential verdict and not a quota wall: the account is healthy, the ad
 * surface simply has not been paid recently. The generic 401/403 arm read it
 * as `auth_rejected` and parked every account for the auth cooldown (five
 * minutes), which turned a one-request recovery into an outage — the adapter
 * already shows an ad and replays the turn, so this arm only exists to keep a
 * genuinely unrecoverable refusal (no ad inventory) from being classified as
 * an auth fault.
 */
export const FREEPI_ADS_REQUIRED_COOLDOWN_MS = 30_000;

export const freepiRules: readonly AccountErrorRule[] = [
  {
    name: "freepi-ads-required",
    match: (s) =>
      (s.providerId === undefined || s.providerId === "freepi") &&
      (s.providerCode === "ads_required" || s.lower.includes("ads_required")),
    decide: (s) => {
      const cooldownMs = FREEPI_ADS_REQUIRED_COOLDOWN_MS;
      return s.result(
        "rate_limit_transient",
        "cooldown",
        cooldownMs,
        new Date(Date.now() + cooldownMs),
        s.reason("free-pi paused free completions until an ad is shown"),
        s.canMutate,
      );
    },
  },
];
