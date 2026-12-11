import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { askLine } from "../src/homeserver/op/host.js";

// INFER-577: the confirmation prompt on a real readline interface (first M5 run lost the answer).
describe("op askLine", () => {
  it("returns the typed word, trimmed, from an interactive terminal", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const answer = askLine(input, output, "5. Skriv gate-b: ", true);
    input.write("gate-b\r\n");
    expect(await answer).toBe("gate-b");
    expect(output.read()?.toString()).toBe("5. Skriv gate-b: ");
  });

  it("returns null at end of input without a line", async () => {
    const input = new PassThrough();
    const answer = askLine(input, new PassThrough(), "q: ", true);
    input.end();
    expect(await answer).toBeNull();
  });

  it("returns null without a TTY and never reads", async () => {
    expect(await askLine(new PassThrough(), new PassThrough(), "q: ", false)).toBeNull();
  });
});
