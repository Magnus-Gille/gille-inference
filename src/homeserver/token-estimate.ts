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

/** Path of a discountable payload: message index, content-part index, and its field. */
type PayloadPath = string;
const payloadPath = (message: number, part: number, field: "image_url" | "url"): PayloadPath =>
  `${message}/${part}/${field}`;

interface ImageFootprint {
  images: number;
  /** Paths of the discountable data-URL payloads, classified on the decoded body. */
  payloads: PayloadPath[];
}

function footprint(body: unknown): ImageFootprint {
  const result: ImageFootprint = { images: 0, payloads: [] };
  if (body === null || typeof body !== "object" || Array.isArray(body)) return result;
  const messages = (body as Record<string, unknown>)["messages"];
  if (!Array.isArray(messages)) return result;
  messages.forEach((message, m) => {
    if (message === null || typeof message !== "object" || Array.isArray(message)) return;
    const content = (message as Record<string, unknown>)["content"];
    if (!Array.isArray(content)) return;
    content.forEach((part, c) => {
      if (part === null || typeof part !== "object" || Array.isArray(part)) return;
      const p = part as Record<string, unknown>;
      if (p["type"] !== "image_url") return;
      result.images += 1;
      const field = p["image_url"];
      if (typeof field === "string") {
        if (DATA_IMAGE_BASE64.test(field)) result.payloads.push(payloadPath(m, c, "image_url"));
      } else if (field !== null && typeof field === "object" && !Array.isArray(field)) {
        const url = (field as Record<string, unknown>)["url"];
        if (typeof url === "string" && DATA_IMAGE_BASE64.test(url)) result.payloads.push(payloadPath(m, c, "url"));
      }
    });
  });
  return result;
}

/** Number of image parts and of discountable data-URL payloads (for diagnostics and tests). */
export function imageFootprint(body: unknown): { images: number; dataUrls: number } {
  const { images, payloads } = footprint(body);
  return { images, dataUrls: payloads.length };
}

/**
 * Raw (as-sent) lengths, without the quotes, of the string tokens at the image payload paths
 * `messages[m].content[c].image_url` and `messages[m].content[c].image_url.url`, read from the
 * raw JSON by position. Duplicate object keys resolve like JSON.parse: the last one wins. The
 * body is already known to be valid JSON. Throws on anything unexpected; the caller then
 * discounts nothing, which can only over-count.
 */
function rawPayloadSpans(raw: string): Map<PayloadPath, number> {
  const spans = new Map<PayloadPath, number>();
  let i = 0;
  const ws = (): void => {
    while (i < raw.length) {
      const c = raw.charCodeAt(i);
      if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) i++; else break;
    }
  };
  // Returns the raw token [start, end) of the string starting at i; leaves i after it.
  const stringToken = (): [number, number] => {
    if (raw.charCodeAt(i) !== 0x22) throw new Error("expected string");
    const start = i;
    i++;
    while (i < raw.length) {
      const c = raw.charCodeAt(i);
      if (c === 0x5c) { i += 2; continue; }
      if (c === 0x22) { i++; return [start, i]; }
      i++;
    }
    throw new Error("unterminated string");
  };
  // path: the keys/indexes from the root, only tracked while it can still reach a payload.
  const value = (path: Array<string | number> | null): void => {
    ws();
    const c = raw[i];
    if (c === "{") {
      i++;
      ws();
      if (raw[i] === "}") { i++; return; }
      for (;;) {
        ws();
        const [ks, ke] = stringToken();
        const key = JSON.parse(raw.slice(ks, ke)) as string;
        ws();
        if (raw[i] !== ":") throw new Error("expected colon");
        i++;
        value(childPath(path, key));
        ws();
        if (raw[i] === ",") { i++; continue; }
        if (raw[i] === "}") { i++; return; }
        throw new Error("expected , or }");
      }
    }
    if (c === "[") {
      i++;
      ws();
      if (raw[i] === "]") { i++; return; }
      for (let index = 0; ; index++) {
        value(childPath(path, index));
        ws();
        if (raw[i] === ",") { i++; continue; }
        if (raw[i] === "]") { i++; return; }
        throw new Error("expected , or ]");
      }
    }
    if (c === '"') {
      const [start, end] = stringToken();
      const target = path === null ? null : payloadTarget(path);
      if (target !== null) spans.set(target, end - start - 2);
      return;
    }
    // number, true, false, null
    while (i < raw.length && !",]} \n\r\t".includes(raw[i]!)) i++;
  };
  value([]);
  return spans;
}

const PAYLOAD_PATH_SHAPE: Array<(step: string | number) => boolean> = [
  (s) => s === "messages", (s) => typeof s === "number", (s) => s === "content",
  (s) => typeof s === "number", (s) => s === "image_url", (s) => s === "url",
];

function childPath(path: Array<string | number> | null, step: string | number): Array<string | number> | null {
  if (path === null || path.length >= PAYLOAD_PATH_SHAPE.length) return null;
  return PAYLOAD_PATH_SHAPE[path.length]!(step) ? [...path, step] : null;
}

function payloadTarget(path: Array<string | number>): PayloadPath | null {
  if (path.length === 5) return payloadPath(path[1] as number, path[3] as number, "image_url");
  if (path.length === 6) return payloadPath(path[1] as number, path[3] as number, "url");
  return null;
}

/**
 * Estimate prompt tokens for a chat body. Pass the already-parsed body when available; otherwise
 * the raw body is parsed here, and a body that is not JSON falls back to chars/4.
 *
 * Text is always measured as raw (as-sent) characters, exactly as for a body without images, so
 * adding an image can never lower the estimate of the rest. Which fields are image payloads is
 * decided on the decoded body; the discount for each is the raw length of that exact field,
 * located by its JSON path, so the client's escaping (for example `/` as `\/`, or an escaped
 * colon in `data:`) cannot change the estimate, and a copy of the URL in a text part is never
 * discounted.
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
  let discounted = 0;
  if (payloads.length > 0) {
    try {
      const spans = rawPayloadSpans(rawBody);
      for (const path of payloads) discounted += spans.get(path) ?? 0;
    } catch {
      discounted = 0; // unexpected shape: discount nothing (over-counts, never under-counts)
    }
  }
  const textChars = Math.max(0, rawBody.length - discounted);
  return Math.ceil(textChars / CHARS_PER_TOKEN) + images * IMAGE_TOKEN_ESTIMATE;
}
