/**
 * Anthropic-shaped message ids.
 *
 * The wire's own ids are `msg_` + 24 base62 characters (`msg_01XFDUDYJgAACzvnptvVoYEL`).
 * A gateway that invents `msg-<uuid>` still "works" for SDKs that treat the id
 * as opaque, but a conformance probe reads it as a partial match: the prefix is
 * right and the body is not. Same for the tool ids the gateway has to mint.
 */
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function randomToken(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = "";
  for (const byte of bytes) out += BASE62[byte % BASE62.length];
  return out;
}

/** A fresh `msg_` id, shaped like the upstream's own. */
export function newMessageId(): string {
  return `msg_${randomToken(24)}`;
}
