// Free-pi realm constants.
//
// A single deployment with no regional variants: the backend base URL is the
// same for everyone (FREEPI_BASE_URL defaults to https://api.freepi.ai). The
// chat wire is OpenAI-completions (`/v1/chat/completions`), and the credential
// is a JWT issued by the backend (device flow or guest), sent as
// `Authorization: Bearer <jwt>`.

/** Default backend base URL, matching FREEPI_BASE_URL. */
export const FREEPI_BASE_URL = "https://api.freepi.ai";

/** Chat completions path, relative to the base URL (OpenAI-completions). */
export const FREEPI_CHAT_PATH = "/v1/chat/completions";

/** Ad fetch/impression paths, relative to the base URL. */
export const FREEPI_AD_NEXT_PATH = "/ads/next";
export const FREEPI_AD_IMPRESSION_PATH = "/ads/impression";

/**
 * How long one shown ad keeps the account's free lane open before the gate
 * asks for another. The client renders a banner per user turn, so anything
 * short of a turn is faithful; the window only exists to stop a burst of
 * turns from spending one ad request each.
 */
export const FREEPI_AD_IMPRESSION_TTL_MS = 120_000;

/** Header carrying the rendered ad's `click_token` (free-pi-cli 0.6.27+). */
export const FREEPI_AD_TOKEN_HEADER = "x-freepi-ad-token";

/** Header correlating one turn's ad with the completion it pays for. */
export const FREEPI_TURN_HEADER = "x-turn-id";

/** Consent version shipped in 0.6.14. */
export const FREEPI_CONSENT_VERSION = "4";

/** Provider id used by the registry. */
export const FREEPI_PROVIDER_ID = "freepi";

/** Static roster fallback; the live `/client-version` catalog replaces it. */
export const FREEPI_DEFAULT_MODEL = "deepseek/deepseek-v4-flash";

/** Context window the provider reports for every model (the client hardcodes 200k). */
export const FREEPI_CONTEXT_WINDOW = 200_000;

/** Maximum output tokens the client requests (hardcoded in the bundle). */
export const FREEPI_MAX_OUTPUT_TOKENS = 8192;
