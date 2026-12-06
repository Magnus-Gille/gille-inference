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
 * payload from the character count and adds a fixed per-image budget instead. It applies to
 * `/v1/chat/completions` only; `/delegate` keeps raw chars/4. Only a data URL with
 * an `image/*` media type and base64 encoding is discounted, and only inside an `image_url` part, so
 * text disguised as a data URL in a text part is still counted as text. The rest of the body,
 * including the image part's JSON framing, still counts at chars/4. Post-hoc reconciliation to
 * the model's reported usage is unchanged.
 */

/**
 * Conservative per-image reservation. Qwen-VL-style encoders on the M5 produce roughly a few hundred
 * to ~2k tokens for a full-size screenshot; the reservation is reconciled to real usage afterwards.
 */
export const IMAGE_TOKEN_ESTIMATE = 4096;

const CHARS_PER_TOKEN = 4;
const DATA_IMAGE_BASE64 = /^data:image\/[a-z0-9.+-]+(?:;[a-z0-9.+-]+=[^;,]*)*;base64,/i;

interface ImageFootprint {
  images: number;
  /** Holder object and key of every discountable data-URL payload. */
  payloads: Array<{ holder: Record<string, unknown>; key: string }>;
}

function footprint(body: unknown): ImageFootprint {
  const result: ImageFootprint = { images: 0, payloads: [] };
  if (body === null || typeof body !== "object" || Array.isArray(body)) return result;
  const messages = (body as Record<string, unknown>)["messages"];
  if (!Array.isArray(messages)) return result;
  for (const message of messages) {
    if (message === null || typeof message !== "object") continue;
    const content = (message as Record<string, unknown>)["content"];
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part === null || typeof part !== "object" || Array.isArray(part)) continue;
      const p = part as Record<string, unknown>;
      if (p["type"] !== "image_url") continue;
      result.images += 1;
      const field = p["image_url"];
      if (typeof field === "string") {
        if (DATA_IMAGE_BASE64.test(field)) result.payloads.push({ holder: p, key: "image_url" });
      } else if (field !== null && typeof field === "object" && !Array.isArray(field)) {
        const holder = field as Record<string, unknown>;
        const url = holder["url"];
        if (typeof url === "string" && DATA_IMAGE_BASE64.test(url)) result.payloads.push({ holder, key: "url" });
      }
    }
  }
  return result;
}

/** Number of image parts and of discountable data-URL payloads (for diagnostics and tests). */
export function imageFootprint(body: unknown): { images: number; dataUrls: number } {
  const { images, payloads } = footprint(body);
  return { images, dataUrls: payloads.length };
}

/**
 * Raw (as-sent) JSON length of the string tokens in `rawBody` that decode to one of `payloads`,
 * matching each payload occurrence at most once. Only string tokens that start with `"data:` are
 * decoded; any other spelling is simply not discounted, which can only over-count.
 */
function rawPayloadChars(rawBody: string, payloads: string[]): number {
  const remaining = new Map<string, number>();
  for (const payload of payloads) remaining.set(payload, (remaining.get(payload) ?? 0) + 1);
  let discounted = 0;
  let i = 0;
  while (i < rawBody.length && remaining.size > 0) {
    if (rawBody.charCodeAt(i) !== 0x22) { i++; continue; } // outside a string token
    let end = i + 1;
    while (end < rawBody.length) {
      const c = rawBody.charCodeAt(end);
      if (c === 0x5c) { end += 2; continue; } // backslash escape
      if (c === 0x22) break;
      end++;
    }
    if (rawBody.startsWith('"data:', i)) {
      const token = rawBody.slice(i, end + 1);
      let value: unknown;
      try { value = JSON.parse(token); } catch { value = undefined; }
      const left = typeof value === "string" ? remaining.get(value) : undefined;
      if (typeof value === "string" && left !== undefined) {
        discounted += token.length - 2; // the quotes stay counted as framing
        if (left === 1) remaining.delete(value); else remaining.set(value, left - 1);
      }
    }
    i = end + 1;
  }
  return discounted;
}

/**
 * Estimate prompt tokens for a chat body. Pass the already-parsed body when available; otherwise
 * the raw body is parsed here, and a body that is not JSON falls back to chars/4.
 *
 * Text is always measured as raw (as-sent) characters, exactly as for a body without images, so
 * adding an image can never lower the estimate of the rest. Each discountable data-URL payload
 * is subtracted in its own raw spelling, so the client's escaping inside the base64 (for example
 * `/` as `\/`) cannot change the estimate either.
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
  const { images, payloads } = footprint(body);
  if (images === 0) return Math.ceil(rawBody.length / CHARS_PER_TOKEN);
  const values = payloads.map(({ holder, key }) => holder[key] as string);
  const textChars = Math.max(0, rawBody.length - rawPayloadChars(rawBody, values));
  return Math.ceil(textChars / CHARS_PER_TOKEN) + images * IMAGE_TOKEN_ESTIMATE;
}
