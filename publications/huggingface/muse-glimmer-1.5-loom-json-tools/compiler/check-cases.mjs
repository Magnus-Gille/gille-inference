#!/usr/bin/env node
// Compiles every case in ../cases and compares the table with the one that was used in the measurement.
import { readFileSync } from "node:fs";
import { prepareRequest } from "./dist/prepare.js";

let wrong = 0, count = 0;
for (const file of ["json-cases.json", "tool-cases.json"]) {
  for (const item of JSON.parse(readFileSync(new URL(`../cases/${file}`, import.meta.url), "utf8"))) {
    const request = item.request ?? { response_format: item.response_format };
    const same = prepareRequest(request).constraint === item.constraint;
    console.log(`${same ? "same     " : "DIFFERENT"} ${file} ${item.name}`);
    count += 1;
    wrong += same ? 0 : 1;
  }
}
console.log(`${count - wrong} of ${count} tables are identical`);
process.exitCode = wrong === 0 ? 0 : 1;
