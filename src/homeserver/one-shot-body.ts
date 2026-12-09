/**
 * A request body that fetch cannot replay (INFER-570). fetch re-sends a body that has a replayable
 * source (a string, bytes) on HTTP 421 by itself, and on some redirects; a stream body has no
 * source, so a leased start sends exactly one POST. `contentLength` keeps the framing the backend
 * saw before (no chunked transfer-encoding).
 */
export function oneShotBody(text: string): { body: ReadableStream<Uint8Array>; contentLength: string } {
  const bytes = new TextEncoder().encode(text);
  return {
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    contentLength: String(bytes.byteLength),
  };
}
