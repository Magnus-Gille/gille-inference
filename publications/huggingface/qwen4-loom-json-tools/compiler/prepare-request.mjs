#!/usr/bin/env node
// Reads an OpenAI chat request from a file or stdin and writes it with its compiled constraint.
// Usage: node compiler/prepare-request.mjs request.json > prepared.json
import { readFileSync } from "node:fs";
import { prepareRequest } from "./dist/prepare.js";

try {
  const request = JSON.parse(readFileSync(process.argv[2] ?? 0, "utf8"));
  process.stdout.write(`${JSON.stringify(prepareRequest(request))}\n`);
} catch (error) {
  console.error(`cannot prepare the request: ${error.message}`);
  process.exitCode = 1;
}
