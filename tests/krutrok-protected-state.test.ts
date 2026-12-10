import { describe, expect, it, vi } from "vitest";
import { collectProbeHealth } from "../src/homeserver/krutrok-protected-state.js";

const ready = { model: "model-a", state: "ready" };
const observation = {
  imageUrl: "",
  imageWorkerAvailable: false,
  observeRunning: async () => [ready],
  observeOom: async () => 0,
};

describe("Krutrök protected gateway evidence", () => {
  it("reports disabled image service without making a backend request", async () => {
    const fetch = vi.fn();
    await expect(collectProbeHealth({ ...observation, fetch })).resolves.toEqual({
      residentModels: ["model-a"], oomKills: 0, imageModels: null,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("checks a configured image service using only loopback model discovery", async () => {
    const fetch = vi.fn(async () => Response.json({
      object: "list",
      data: [{ id: "image-b", object: "model" }, { id: "image-a", object: "model" }],
    }));
    await expect(collectProbeHealth({
      ...observation, fetch, imageUrl: "http://127.0.0.1:8093", imageWorkerAvailable: true,
    })).resolves.toMatchObject({ imageModels: ["image-a", "image-b"] });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(new URL("http://127.0.0.1:8093/v1/models"),
      expect.objectContaining({ method: "GET", redirect: "error", cache: "no-store" }));
  });

  it("observes ready residents and OOM after the image-sidecar request", async () => {
    const calls: string[] = [];
    await collectProbeHealth({
      imageUrl: "http://127.0.0.1:8093", imageWorkerAvailable: true,
      fetch: async () => {
        calls.push("image");
        return Response.json({ object: "list", data: [{ id: "image-a", object: "model" }] });
      },
      observeRunning: async () => { calls.push("resident"); return [ready]; },
      observeOom: async () => { calls.push("oom"); return 0; },
    });
    expect(calls).toEqual(["image", "resident", "oom"]);
  });

  it.each(["http://localhost:8093", "http://192.0.2.1:8093", "http://user@127.0.0.1:8093"])(
    "refuses an image endpoint outside the literal loopback policy: %s", async (imageUrl) => {
      const fetch = vi.fn();
      await expect(collectProbeHealth({
        ...observation, fetch, imageUrl, imageWorkerAvailable: true,
      })).rejects.toThrow("loopback backend");
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("refuses a missing image worker and an empty backend model inventory", async () => {
    const fetch = vi.fn(async () => Response.json({ object: "list", data: [] }));
    const imageUrl = "http://127.0.0.1:8093";
    await expect(collectProbeHealth({ ...observation, fetch, imageUrl })).rejects.toThrow("image worker");
    expect(fetch).not.toHaveBeenCalled();
    await expect(collectProbeHealth({
      ...observation, fetch, imageUrl, imageWorkerAvailable: true,
    })).rejects.toThrow("model inventory");
  });

  it("keeps malformed image URLs out of error diagnostics", async () => {
    const fetch = vi.fn();
    const error = await collectProbeHealth({
      ...observation, fetch, imageWorkerAvailable: true, imageUrl: "http://user:fixture-private-part@[bad-host/",
    }).then(() => null, (failure: unknown) => failure);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("configured image backend address");
    expect(JSON.stringify(error)).not.toContain("fixture-private-part");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses duplicate or non-ready residents and unobserved OOM state", async () => {
    for (const observeRunning of [async () => [ready, ready], async () => [{ ...ready, state: "starting" }]]) {
      await expect(collectProbeHealth({ ...observation, fetch: vi.fn(), observeRunning })).rejects.toThrow("model set");
    }
    await expect(collectProbeHealth({ ...observation, fetch: vi.fn(), observeOom: async () => null }))
      .rejects.toThrow("unavailable or malformed");
  });
});
