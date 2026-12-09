/** The receipt and gateway key stay on a private, same-owner Unix socket. */
import { chmodSync, lstatSync } from "node:fs";
import { createServer, request, type RequestListener, type Server } from "node:http";

const DIRECTORY = "/run/krutrok-maintenance";
const SOCKET = `${DIRECTORY}/gateway.sock`;
const WINDOW_PATH = "/admin/maintenance/window";
const MAX_RESPONSE_BYTES = 64 * 1024;
// An origin for the existing client's URL construction. This transport never resolves it.
export const KRUTROK_OPERATOR_ORIGIN = "http://127.0.0.1:1";

function checkDirectory(gatewayUid: number): void {
  if (!Number.isSafeInteger(gatewayUid) || gatewayUid <= 0) {
    throw new Error("Krutrök operator socket requires a dedicated gateway UID");
  }
  for (const path of ["/", "/run", DIRECTORY]) {
    const st = lstatSync(path);
    const privateDirectory = path === DIRECTORY;
    if (!st.isDirectory() || st.uid !== (privateDirectory ? gatewayUid : 0)
      || (privateDirectory ? (st.mode & 0o7777) !== 0o700 : (st.mode & 0o022) !== 0)) {
      throw new Error("Krutrök operator socket directory is unsafe");
    }
  }
}

function checkSocket(gatewayUid: number): void {
  checkDirectory(gatewayUid);
  const st = lstatSync(SOCKET);
  if (!st.isSocket() || st.uid !== gatewayUid || (st.mode & 0o7777) !== 0o600) {
    throw new Error("Krutrök operator socket does not belong to the approved gateway");
  }
}

export function createKrutrokOperatorServer(handler: RequestListener): Server {
  return createServer((req, res) => {
    res.setHeader("Connection", "close");
    const statusRead = req.method === "GET" && req.headers["transfer-encoding"] === undefined
      && (req.headers["content-length"] === undefined || req.headers["content-length"] === "0");
    if (req.url !== WINDOW_PATH || (req.method !== "POST" && !statusRead)) {
      res.writeHead(404).end();
      return;
    }
    handler(req, res);
  });
}

export async function listenOnKrutrokOperatorSocket(server: Server): Promise<void> {
  const uid = process.geteuid?.();
  if (process.platform !== "linux" || uid === undefined || process.getuid?.() !== uid) {
    throw new Error("Krutrök operator socket requires the isolated Linux gateway account");
  }
  checkDirectory(uid);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(SOCKET, () => {
      server.removeListener("error", reject);
      try {
        chmodSync(SOCKET, 0o600);
        checkSocket(uid);
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  });
}

export function createKrutrokOperatorFetch(gatewayUid: number): typeof fetch {
  checkSocket(gatewayUid);
  return async (input, init) => {
    const post = init?.method === "POST" && typeof init.body === "string" && Buffer.byteLength(init.body) <= 8_192;
    const statusRead = init?.method === "GET" && init.body == null;
    if (input !== KRUTROK_OPERATOR_ORIGIN + WINDOW_PATH || init?.redirect !== "error" || (!post && !statusRead)) {
      throw new Error("Krutrök operator transport only permits the maintenance window request");
    }
    checkSocket(gatewayUid);
    const body = post && typeof init.body === "string" ? init.body : "";
    const headers = { ...Object.fromEntries(new Headers(init.headers)), "content-length": String(Buffer.byteLength(body)) };
    return new Promise<Response>((resolve, reject) => {
      const outgoing = request({
        socketPath: SOCKET, path: WINDOW_PATH, method: init.method, agent: false, headers,
        signal: init.signal ?? undefined,
      }, (incoming) => {
        void (async () => {
          const status = incoming.statusCode;
          if (status === undefined || (status >= 300 && status < 400)) {
            incoming.destroy();
            throw new Error("Krutrök maintenance gateway returned an invalid response status");
          }
          const chunks: Buffer[] = [];
          let bytes = 0;
          for await (const chunk of incoming) {
            bytes += (chunk as Buffer).length;
            if (bytes > MAX_RESPONSE_BYTES) {
              incoming.destroy();
              throw new Error("Krutrök maintenance response exceeded its bound");
            }
            chunks.push(chunk as Buffer);
          }
          resolve(new Response(Buffer.concat(chunks).toString("utf8"), { status }));
        })().catch(reject);
      });
      outgoing.on("error", reject);
      outgoing.end(body);
    });
  };
}
