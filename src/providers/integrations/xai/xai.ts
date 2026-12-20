/**
 * xAI Grok subscription provider (`xai`).
 *
 * This is the **paid** xAI API at `api.x.ai`, reached with the SuperGrok /
 * X Premium+ OAuth token from the xAI device flow. It is deliberately a
 * separate provider from `grok`: that one is the Grok Build *free* CLI surface
 * at `cli-chat-proxy.grok.com`, which carries the CLI's own session, turn-index,
 * and identity headers. The two share an authorization server and a client id
 * but not a base URL, a header set, or a model roster, so keeping them apart
 * means neither one's wire contract can drift into the other.
 *
 * The wire is the plain OpenAI Responses shape, so no bespoke adapter is
 * needed: the shared `OpenAICompatibleAdapter` serializes it and only the base
 * URL, the `/v1` endpoint paths, and the effort mapping below are xAI-specific.
 */
import { OpenAICompatibleAdapter, withBearerAuthentication } from "../../adapters/compatible-adapter";
import type { CanonicalRequest } from "../../../protocol/canonical-model";
import type { ProviderAdapter, ProviderDispatchContext, ProviderDispatchTarget } from "../../provider-contracts";
import { providerBaseUrl } from "../../provider-metadata";
import { getGrokVersion } from "../../operations/client-versions";
import { defineModel } from "../../provider-model-definition";
import type { ModelDefinition } from "../../provider-model-definition";

export const XAI_PROVIDER_ID = "xai" as const;
export const XAI_BASE_URL = providerBaseUrl("xai");
/** Endpoint paths on the versioned `api.x.ai/v1` root. */
export const XAI_RESPONSES_PATH = "/responses" as const;

/**
 * xAI's own reasoning-effort scale is `low`/`medium`/`high`.
 *
 * It has no `minimal` and no tier above `high`, so the canonical values the
 * shared Responses codec emits for those two are translated here. The mapping
 * is applied **after** translation, which is why `max` arrives as `xhigh`: the
 * codec clamps the canonical scale to the Responses wire's
 * `minimal…xhigh` ladder first, and `xhigh` is what xAI must not receive.
 */
const XAI_EFFORT_MAP: Readonly<Record<string, string>> = Object.freeze({
  minimal: "low",
  xhigh: "high",
  max: "high",
});

/**
 * Rewrites the effort dial to the value xAI accepts.
 *
 * `reasoning.effort` is read and replaced in place; a request with no
 * reasoning block is left exactly as the shared codec serialized it.
 */
function normalizeXaiPayload(payload: Record<string, unknown>): void {
  const reasoning = payload.reasoning;
  if (reasoning === null || typeof reasoning !== "object" || Array.isArray(reasoning)) return;
  const effort = (reasoning as Record<string, unknown>).effort;
  if (typeof effort !== "string") return;
  const mapped = XAI_EFFORT_MAP[effort];
  if (mapped !== undefined) (reasoning as Record<string, unknown>).effort = mapped;
}

import { catalogRows } from "../shared/catalog-rows";

type XaiCatalogRow = readonly [
  id: string,
  contextLimit: number,
  outputLimit: number,
  options?: { readonly vision?: boolean; readonly reasoning?: boolean },
];

const xaiModel = catalogRows<XaiCatalogRow>({
  providerId: XAI_PROVIDER_ID,
  caps: {
    wireFamily: "responses",
    endpoint: XAI_RESPONSES_PATH,
    toolCall: true,
  },
  translate: ([, contextLimit, outputLimit, options]) => ({
    ctx: contextLimit,
    out: outputLimit,
    vision: options?.vision ?? true,
    reasoning: options?.reasoning ?? true,
  }),
});

/**
 * Static fallback catalog.
 *
 * The account's own `/v1/models` is authoritative for what the subscription may
 * use; this list is the offline floor, and its limits come from the models.dev
 * snapshot's `xai` rows where it knows the id.
 */
export const XAI_MODELS: readonly ModelDefinition[] = ([
  ["grok-4.7", 500_000, 64_000],
  ["grok-4.6", 500_000, 64_000],
  ["grok-4.5", 500_000, 64_000],
  ["grok-4.3", 1_000_000, 64_000],
  ["grok-build", 512_000, 64_000],
] as const satisfies readonly XaiCatalogRow[]).map(xaiModel);

/**
 * xAI image-generation lineup, served by `POST /v1/images/generations`
 * (`https://api.x.ai/v1/images/generations`), not by the chat/responses wire.
 *
 * Discovery from the account's `/v1/models` lists these ids as plain chat rows,
 * so an image request resolved to an `llm` candidate and the native image route
 * answered `no eligible route serves the 'imageGeneration' service`. These rows
 * declare the native service; the shared OpenAI-compatible adapter posts the
 * body to the candidate's own endpoint path when it has no bespoke image codec.
 */
export const XAI_IMAGE_MODELS: readonly ModelDefinition[] = [
  "grok-imagine-image",
  "grok-imagine-image-2.0",
].map((id) =>
  defineModel({
    id,
    providerId: XAI_PROVIDER_ID,
    endpoint: "/images/generations",
    serviceKind: "imageGeneration",
    output: ["image"],
    toolCall: false,
  }),
);

/**
 * xAI video-generation lineup, served by `POST /v1/videos/generations`
 * (`https://api.x.ai/v1/videos/generations`). Same story as the image rows:
 * discovery files them as chat models, so the native video surface found no
 * `videoGeneration` candidate. The submit answers `{request_id}`, polled at
 * `GET /v1/videos/{request_id}`.
 */
export const XAI_VIDEO_MODELS: readonly ModelDefinition[] = [
  "grok-imagine-video",
  "grok-imagine-video-1.5",
  "grok-imagine-video-1.5-lite",
].map((id) =>
  defineModel({
    id,
    providerId: XAI_PROVIDER_ID,
    endpoint: "/videos/generations",
    serviceKind: "videoGeneration",
    output: ["video"],
    toolCall: false,
  }),
);

/**
 * OpenAI `size` → xAI `aspect_ratio` (and `resolution`) for the images endpoint.
 *
 * xAI's `/v1/images/generations` never reads OpenAI's `size`: the ratio comes
 * from `aspect_ratio` (1:1, 16:9, 9:16, 4:3, 3:4, 3:2, 2:3, 2:1, 1:2, …; `auto`
 * when omitted) and the long edge from `resolution` (`1k` default, `2k`).
 * A request that only sends `size` therefore lands on the model default and
 * every studio image came back 3:4. The OpenAI-compatible sizes the studio
 * offers map onto the closest published ratio; anything unrecognised is left
 * untouched.
 */
const XAI_ASPECT_BY_SIZE: Readonly<Record<string, string>> = Object.freeze({
  "256x256": "1:1",
  "512x512": "1:1",
  "1024x1024": "1:1",
  "1024x1792": "9:16",
  "1792x1024": "16:9",
});

/**
 * OpenAI `quality` → xAI `quality` (`low` | `medium` | `auto`). xAI rejects the
 * OpenAI vocabulary (`standard`/`hd`): a request carrying it comes back as a
 * plain-text error the sender cannot parse. The studio's `standard` is the
 * endpoint default, so it drops to `auto`; `hd` pins `medium`.
 */
const XAI_QUALITY_BY_OPENAI: Readonly<Record<string, string | undefined>> = Object.freeze({
  standard: undefined,
  auto: undefined,
  hd: "medium",
  high: "medium",
  low: "low",
  medium: "medium",
});

function normalizeXaiNativePayload(
  body: Record<string, unknown>,
  candidate: ProviderDispatchTarget,
): Record<string, unknown> {
  const endpoint = candidate.endpoint_path ?? "";
  if (!endpoint.includes("/images/generations")) return body;
  const next: Record<string, unknown> = { ...body };
  if (typeof next.quality === "string" && Object.prototype.hasOwnProperty.call(XAI_QUALITY_BY_OPENAI, next.quality)) {
    const mapped = XAI_QUALITY_BY_OPENAI[next.quality];
    if (mapped === undefined) delete next.quality;
    else next.quality = mapped;
  }
  if (next.aspect_ratio === undefined) {
    const size = typeof next.size === "string" ? next.size.trim() : "";
    const aspect = XAI_ASPECT_BY_SIZE[size];
    if (aspect !== undefined) {
      next.aspect_ratio = aspect;
      delete next.size;
      const [width, height] = size.split("x").map(Number);
      if (Math.max(width ?? 0, height ?? 0) >= 1792) next.resolution = "2k";
    }
  }
  return next;
}

const xaiConfig = withBearerAuthentication({
  provider_id: XAI_PROVIDER_ID,
  base_url: XAI_BASE_URL,
  endpoint_paths_by_wire_family: { responses: XAI_RESPONSES_PATH },
  prePayload: normalizeXaiPayload,
  nativePayload: normalizeXaiNativePayload,
  // xAI gates on the CLI client identity the same way the Grok Build surface
  // does; the version is resolved from its published client, not invented.
  buildExtraHeaders: (_context: ProviderDispatchContext, _request?: CanonicalRequest) => {
    const version = getGrokVersion();
    return {
      "x-xai-token-auth": "xai-grok-cli",
      "x-grok-client-version": version,
    };
  },
});

/** xAI Grok subscription adapter. */
export const xaiAdapter: ProviderAdapter = new OpenAICompatibleAdapter(xaiConfig);
