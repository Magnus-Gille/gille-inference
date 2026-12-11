/**
 * Checkout verification (INFER-577). The tool verifies and refuses; it never checks out, resets or
 * installs, because it must not mutate the code it is running.
 */
import { join } from "node:path";

import { OpError } from "./errors.js";
import type { OpHost } from "./host.js";

export const REFRESH_COMMANDS = [
  "git fetch origin && git checkout --detach origin/main",
  "npm ci",
];

export interface CheckoutInfo {
  sha: string;
}

/**
 * Every installed package in package-lock.json must be present in node_modules at the locked
 * version. Returns the first mismatches (at most `limit`).
 */
export function lockMismatches(host: OpHost, repo: string, limit = 5): string[] {
  const lockText = host.readText(join(repo, "package-lock.json"));
  if (lockText === null) return ["package-lock.json saknas"];
  let lock: { packages?: Record<string, { version?: string; optional?: boolean; dev?: boolean; link?: boolean }> };
  try {
    lock = JSON.parse(lockText);
  } catch {
    return ["package-lock.json går inte att läsa"];
  }
  const out: string[] = [];
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    if (path === "" || !path.startsWith("node_modules/") || entry.link === true || entry.version === undefined) continue;
    const text = host.readText(join(repo, path, "package.json"));
    if (text === null) {
      // Optional platform packages (esbuild binaries etc.) are legitimately absent.
      if (entry.optional === true) continue;
      out.push(`${path} saknas`);
    } else {
      let version: unknown;
      try {
        version = (JSON.parse(text) as { version?: unknown }).version;
      } catch {
        version = undefined;
      }
      if (version !== entry.version) out.push(`${path} har fel version`);
    }
    if (out.length >= limit) break;
  }
  return out;
}

export async function verifyCheckout(host: OpHost, repo: string): Promise<CheckoutInfo> {
  const git = (args: string[]) => host.run("git", ["-C", repo, ...args], { timeoutMs: 60_000 });
  const status = await git(["status", "--porcelain", "--untracked-files=normal"]);
  if (status.code !== 0) throw new OpError("CHECKOUT_DIRTY", REFRESH_COMMANDS);
  if (status.stdout.trim() !== "") throw new OpError("CHECKOUT_DIRTY", ["git stash -u   (eller ta bort ändringarna)", ...REFRESH_COMMANDS]);
  const head = (await git(["rev-parse", "HEAD"])).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(head)) throw new OpError("CHECKOUT_NOT_MERGED", REFRESH_COMMANDS);
  // Updates only the remote-tracking ref, never the work tree.
  const fetch = await git(["fetch", "--quiet", "origin", "main"]);
  if (fetch.code !== 0) throw new OpError("CHECKOUT_FETCH_FAILED");
  const merged = await git(["merge-base", "--is-ancestor", head, "origin/main"]);
  if (merged.code !== 0) throw new OpError("CHECKOUT_NOT_MERGED", REFRESH_COMMANDS);
  const mismatches = lockMismatches(host, repo);
  if (mismatches.length > 0) throw new OpError("DEPS_MISMATCH", [...mismatches, "npm ci"]);
  return { sha: head };
}
