import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ─── Portal HTML (self-service invite → key page) ──────────────────────────────────

const PORTAL_HTML_PATH = join(dirname(fileURLToPath(import.meta.url)), "portal.html");
let _portalHtml: string | null = null;
const portalByEmbeddingMedia = new Map<boolean, string>();

/**
 * Load the portal page. Cached after the first read (it is a static asset that ships with
 * the gateway). The page is fully self-contained — inline CSS/JS, no external assets — so it
 * works behind Tailscale / Cloudflare with no CDN dependency.
 */
export function portalHtml(embeddingMediaEnabled = false): string {
  if (_portalHtml === null) _portalHtml = readFileSync(PORTAL_HTML_PATH, "utf-8");
  const cached = portalByEmbeddingMedia.get(embeddingMediaEnabled);
  if (cached !== undefined) return cached;
  const rendered = _portalHtml
    .replace("<!-- EMBEDDING_USES -->", embeddingMediaEnabled
      ? "Text, code, PNG/JPEG images, PCM WAV audio and MP4 video vectors<br>768, 512, 256 or 128 dimensions"
      : "Text and code vectors<br>768, 512, 256 or 128 dimensions")
    .replace("<!-- EMBEDDING_DESC -->", embeddingMediaEnabled
      ? "EmbeddingGemma 2 accepts bounded inline images, audio, video and mixed text/media as well as text/code. Confirm that the model appears in your authenticated /v1/models response; the runtime and your key grant must both be active. Successful calls use ordinary input-token credits and rate limits."
      : "The first EmbeddingGemma 2 serving path accepts text and code. Confirm that embeddinggemma-2 appears in your authenticated /v1/models response; the runtime and your key grant must both be active. Successful calls use ordinary input-token credits and rate limits. Image, audio and video embeddings are not enabled on this endpoint.")
    .replace("<!-- EMBEDDING_MEDIA_EXAMPLE -->", embeddingMediaEnabled
      ? `<p><strong>Inline media embeddings (after model-list check):</strong></p>
        <pre>{"model":"embeddinggemma-2","input":[{"content":[{"type":"image_url","image_url":{"url":"data:image/png;base64,&lt;BASE64&gt;"}}]}],"dimensions":256}</pre>
        <p>Use the same wrapped <span class="badge mono">content</span> shape with
          <span class="badge mono">input_audio:{data,format:"wav"}</span> or
          <span class="badge mono">input_video:{data,format:"mp4"}</span>. The data is raw base64 for WAV/MP4.
          You may mix up to four text/media parts per vector. PNG/JPEG images are limited to 2 MiB and
          2048×2048 pixels; PCM WAV to 3 MiB and 30 seconds; MP4 to 4 MiB, 10 seconds and 64 frames.
          Up to four wrapped vectors per request, with one video total. Media must be inline;
          remote and local URLs are rejected. Failed calls cost zero.</p>`
      : "");
  portalByEmbeddingMedia.set(embeddingMediaEnabled, rendered);
  return rendered;
}

// ─── Voice client (INFER-610) ─────────────────────────────────────────────────────

interface PinnedPage { html: string; csp: string }
const pinnedPages = new Map<string, PinnedPage>();

/**
 * The Swedish voice-assistant page (INFER-610). Static, self-contained and credential-free: the
 * caller pastes their own key and every model call goes through the ordinary authenticated routes
 * (/v1/audio/transcriptions, /v1/chat/completions, /v1/models) on this same origin.
 *
 * GET /host (INFER-601, the owner's host overview) is served the same way.
 *
 * The CSP allows exactly the page's own inline scripts and style block by SHA-256 (no
 * 'unsafe-inline'), because these pages can hold a key. The hashes are computed from
 * the shipped file once, so an edit to a page can never drift from its policy.
 */
function pinnedPage(file: "voice.html" | "host.html"): PinnedPage {
  const cached = pinnedPages.get(file);
  if (cached !== undefined) return cached;
  const html = readFileSync(join(dirname(fileURLToPath(import.meta.url)), file), "utf-8");
  const hashesOf = (tag: "script" | "style"): string => {
    const out: string[] = [];
    for (const m of html.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "g"))) {
      out.push(`'sha256-${createHash("sha256").update(m[1] ?? "", "utf8").digest("base64")}'`);
    }
    return out.length > 0 ? out.join(" ") : "'none'";
  };
  // No style attributes in the page, so its <style> block is hash-pinned too. Scripted style
  // changes (element.style.*) go through the CSSOM, which CSP does not restrict.
  const csp = [
    "default-src 'self'",
    `script-src ${hashesOf("script")}`,
    `style-src ${hashesOf("style")}`,
    "base-uri 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
  const page = { html, csp };
  pinnedPages.set(file, page);
  return page;
}

/**
 * Same hardening as sendHtml, except that the page runs only hash-pinned scripts and that /voice
 * may ask for the microphone of its own origin. connect-src stays 'self' (via default-src), so
 * captured audio can only reach this gateway's authenticated routes.
 */
export function sendPinnedHtml(res: ServerResponse, file: "voice.html" | "host.html"): void {
  const page = pinnedPage(file);
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": page.csp,
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "permissions-policy": `geolocation=(), camera=(), microphone=${file === "voice.html" ? "(self)" : "()"}`,
  });
  res.end(page.html);
}

// ─── hs CLI (client/hs.mjs — served unauthenticated so friends can install before they have a key) ──

// hs.mjs lives two levels up from src/homeserver/ → repo root / client / hs.mjs.
// __dirname equivalent is the directory of this compiled/source file; step back to repo root.
const HS_MJS_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "client", "hs.mjs");
let _hsMjs: string | null = null;

/**
 * Load the hs CLI. Cached after the first read (static asset — never changes at runtime).
 * This file is served unauthenticated at GET /hs (and alias GET /client/hs.mjs) so friends
 * can install it before they have a key, without needing public GitHub repo access.
 */
export function hsMjs(): string {
  if (_hsMjs === null) _hsMjs = readFileSync(HS_MJS_PATH, "utf-8");
  return _hsMjs;
}
