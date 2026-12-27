/** INFER-594: `npm run op -- host` prints the observer's report without the gateway. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../scripts/op.js";
import { FakeM5 } from "./op-fake-host.js";

let dir: string;
const at = (secondsAgo: number) => Date.now() / 1000 - secondsAgo;
const iso = (epoch: number) => new Date(epoch * 1000).toISOString();

function snapshot(secondsAgo: number, text = "MEMORY 90 GiB free\nllama-server :8091"): void {
  const epoch = at(secondsAgo);
  writeFileSync(join(dir, "snapshot.json"), JSON.stringify({
    schema: "m5-observe/v1", generated_epoch: epoch, generated_at: iso(epoch), summary_text: text, alerts: [{ key: "memory" }],
  }));
}

async function run(...argv: string[]): Promise<{ code: number; out: string }> {
  const host = new FakeM5();
  const code = await main(["host", ...argv], host);
  return { code, out: host.out.join("\n") };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "op-host-"));
  vi.stubEnv("HOMESERVER_HOST_SNAPSHOT_DIR", dir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("op host", () => {
  it("prints the text report with its age", async () => {
    snapshot(20);
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^age 2\ds\.\nMEMORY 90 GiB free\nllama-server :8091$/);
    expect(await run("summary")).toMatchObject({ code: 0, out: expect.stringContaining("MEMORY 90 GiB free") });
  });

  it("lets nothing in the files steer the terminal", async () => {
    snapshot(20, "\u001b[1A\u001b[2Kfine\r\u009b2J\u007f\nnext");
    expect((await run()).out).toMatch(/^age 2\ds\.\n\?\[1A\?\[2Kfine\?\?2J\?\nnext$/);
    expect((await run("full")).out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  });

  it("exits 1 when the requested log is missing, unreadable or has stopped", async () => {
    snapshot(20);
    expect(await run("alerts")).toMatchObject({ code: 0 }); // no transition yet
    expect(await run("history")).toMatchObject({ code: 1, out: expect.stringContaining("history.jsonl is absent") });
    writeFileSync(join(dir, "history.jsonl"), JSON.stringify({ t: iso(at(25)) }) + "\n");
    expect(await run("history")).toMatchObject({ code: 0 });
    writeFileSync(join(dir, "history.jsonl"), JSON.stringify({ t: iso(at(7200)) }) + "\n");
    expect(await run("history")).toMatchObject({ code: 1, out: expect.stringContaining("history stopped updating") });
    mkdirSync(join(dir, "alerts.jsonl"));
    expect(await run("alerts")).toMatchObject({ code: 1, out: expect.stringContaining("alerts.jsonl is unreadable") });
  });

  it("prints the requested number of alert transitions", async () => {
    snapshot(20);
    writeFileSync(join(dir, "alerts.jsonl"), [300, 200, 100].map((s) => JSON.stringify({ time: iso(at(s)), key: `a${s}` })).join("\n") + "\n");
    const r = await run("alerts", "2");
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.out) as { current: unknown[]; transitions: { key: string }[] };
    expect(parsed.current).toEqual([{ key: "memory" }]);
    expect(parsed.transitions.map((t) => t.key)).toEqual(["a200", "a100"]);
  });

  it("exits 1 and says so when the snapshot is old or missing", async () => {
    expect(await run()).toMatchObject({ code: 1, out: expect.stringContaining("no snapshot exists") });
    snapshot(900);
    expect(await run()).toMatchObject({ code: 1, out: expect.stringContaining("WARNING: snapshot is 90") });
  });

  it("refuses arguments it does not know", async () => {
    snapshot(20);
    for (const argv of [["run"], ["summary", "5"], ["alerts", "0"], ["alerts", "x"], ["alerts", "5", "extra"], ["--help"]]) {
      expect(await run(...argv), argv.join(" ")).toMatchObject({ code: 2, out: expect.stringContaining("npm run op -- host") });
    }
  });
});
