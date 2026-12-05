/**
 * Pre-admission prompt-token estimate for chat bodies (INFER-548).
 *
 * The gateway reserves quota (credits, TPM, daily budget) before a request reaches the model and
 * reconciles to real usage afterwards. The estimate was raw body characters / 4, which counts every
 * base64 character of a data-URL image as text: three full-size screenshots (~4 MB base64) were
 * estimated at ~1M tokens and refused on TPM before the model ever saw them, although the vision
 * encoder turns each image into a few hundred to a few thousand tokens.
 *
 * This estimator walks `messages[].content[]` and, for each `image_url` part, removes the data-URL
 * payload from the character count and adds a fixed per-image budget instead. Only a data URL with
 * an `image/*` media type and base64 encoding is discounted, and only inside an `image_url` part, so
 * text disguised as a data URL in a text part is still counted as text. Every other byte of the
 * body, including the image part's JSON framing, still counts at chars/4. Post-hoc reconciliation to
 * the model's reported usage is unchanged.
 */

/**
 * Conservative per-image reservation. Qwen-VL-style encoders on the M5 produce roughly a few hundred
 * to ~2k tokens for a full-size screenshot; the reservation is reconciled to real usage afterwards.
 */
export const IMAGE_TOKEN_ESTIMATE = 4096;

const CHARS_PER_TOKEN = 4;
const DATA_IMAGE_BASE64 = /^data:image\/[a-z0-9.+-]+(?:;[a-z0-9.+-]+=[^;,]*)*;base64,/i;

function imageUrlOf(part: Record<string, unknown>): unknown {
  const field = part["image_url"];
  if (typeof field === "string") return field;
  if (field !== null && typeof field === "object" && !Array.isArray(field)) {
    return (field as Record<string, unknown>)["url"];
  }
  return undefined;
}

/** Image parts and the characters of their discountable data-URL payloads. */
export function imageFootprint(body: unknown): { images: number; discountedChars: number } {
  let images = 0;
  let discountedChars = 0;
  if (body === null || typeof body !== "object" || Array.isArray(body)) return { images, discountedChars };
  const messages = (body as Record<string, unknown>)["messages"];
  if (!Array.isArray(messages)) return { images, discountedChars };
  for (const message of messages) {
    if (message === null || typeof message !== "object") continue;
    const content = (message as Record<string, unknown>)["content"];
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part === null || typeof part !== "object" || Array.isArray(part)) continue;
      const p = part as Record<string, unknown>;
      if (p["type"] !== "image_url") continue;
      images += 1;
      const url = imageUrlOf(p);
      if (typeof url === "string" && DATA_IMAGE_BASE64.test(url)) discountedChars += url.length;
    }
  }
  return { images, discountedChars };
}

/**
 * Estimate prompt tokens for a chat body. Pass the already-parsed body when available; otherwise
 * the raw body is parsed here, and a body that is not JSON falls back to chars/4.
 */
export function estimateChatPromptTokens(rawBody: string, parsed?: unknown): number {
  let body = parsed;
  if (body === undefined) {
    try {
      body = JSON.parse(rawBody) as unknown;
    } catch {
      body = undefined;
    }
  }
  const { images, discountedChars } = imageFootprint(body);
  const textChars = Math.max(0, rawBody.length - discountedChars);
  return Math.ceil(textChars / CHARS_PER_TOKEN) + images * IMAGE_TOKEN_ESTIMATE;
}
