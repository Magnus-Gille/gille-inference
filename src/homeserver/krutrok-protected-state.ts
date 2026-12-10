import { z } from "zod";
import { readBounded } from "./strix-residency.js";

const modelId = z.string().min(1).max(256);
const modelSet = z.array(modelId).max(128)
  .refine((ids) => new Set(ids).size === ids.length)
  .transform((ids) => [...ids].sort());
const inventorySchema = z.object({
  residentModels: modelSet,
  imageModels: modelSet.refine((ids) => ids.length > 0).nullable(),
}).strict();
const healthSchema = inventorySchema.extend({ oomKills: z.number().int().nonnegative() });

export type KrutrokProtectedInventory = z.input<typeof inventorySchema>;
export type KrutrokProbeHealth = z.output<typeof healthSchema>;

export function approvedInventory(value: unknown): KrutrokProtectedInventory {
  const parsed = inventorySchema.safeParse(value);
  if (!parsed.success) throw new Error("Krutrök probe requires an approved protected model and image inventory");
  return parsed.data;
}

export function parseProbeHealth(value: unknown): KrutrokProbeHealth {
  const parsed = healthSchema.safeParse(value);
  if (!parsed.success) throw new Error("Krutrök probe health was unavailable or malformed");
  return parsed.data;
}

export function readyModelIds(rows: readonly { model: string; state: string }[]): string[] {
  if (rows.some((row) => row.state !== "ready")) {
    throw new Error("Krutrök probe did not observe a stable ready model set");
  }
  const ids = modelSet.safeParse(rows.map((row) => row.model));
  if (!ids.success) throw new Error("Krutrök probe observed an invalid resident model set");
  return ids.data;
}

export function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

const imageDirectory = z.object({
  object: z.literal("list"),
  data: z.array(z.object({ id: modelId, object: z.literal("model") })).min(1).max(128),
});

async function observeImageModels(imageUrl: string, workerAvailable: boolean, read: typeof fetch,
                                  signal: AbortSignal): Promise<string[] | null> {
  if (imageUrl === "") return null;
  let url: URL;
  try {
    url = new URL(imageUrl);
  } catch {
    throw new Error("Krutrök probe cannot verify the configured image backend address");
  }
  if (!workerAvailable || url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname)
    || url.username || url.password || url.search || url.hash) {
    throw new Error("Krutrök probe cannot verify the configured image worker and loopback backend");
  }
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/v1/models`;
  const response = await read(url, { method: "GET", signal, redirect: "error", cache: "no-store" });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Krutrök probe image backend was unavailable");
  }
  const raw = await readBounded(response, 64 * 1024);
  let directoryValue: unknown;
  try {
    directoryValue = JSON.parse(raw);
  } catch {
    throw new Error("Krutrök probe image backend returned invalid JSON");
  }
  const directory = imageDirectory.safeParse(directoryValue);
  if (!directory.success) throw new Error("Krutrök probe image backend did not report a model inventory");
  return directory.data.data.map((row) => row.id);
}

export async function collectProbeHealth(options: {
  imageUrl: string;
  imageWorkerAvailable: boolean;
  observeRunning(signal: AbortSignal): Promise<Array<{ model: string; state: string }>>;
  observeOom(): Promise<number | null>;
  fetch: typeof fetch;
}): Promise<KrutrokProbeHealth> {
  const signal = AbortSignal.timeout(2_000);
  const imageModels = await observeImageModels(options.imageUrl, options.imageWorkerAvailable, options.fetch, signal);
  signal.throwIfAborted();
  const resident = await options.observeRunning(signal);
  const oomKills = await options.observeOom();
  signal.throwIfAborted();
  return parseProbeHealth({ residentModels: readyModelIds(resident), oomKills, imageModels });
}
