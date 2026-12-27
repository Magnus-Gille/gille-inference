/**
 * Short-lived operator keys (INFER-577, ADR-011).
 *
 * A procedure declares the scope and lifetime it needs; the broker mints an `op-<run-id>-k<n>`
 * key through the pinned root script, which writes it straight into
 * /run/m5-op/<run-id>/<credential> (root-only tmpfs). The tool never reads the key. systemd hands
 * it to the procedure's unit with `LoadCredential=`, and the broker revokes every `op-<run-id>-*`
 * alias once the procedure has verified its end state (or on abort). Expiry is the backstop.
 */
import { OpError } from "./errors.js";
import type { OpHost } from "./host.js";
import { rootResult, rootScript } from "./root-script.js";

export type KeyScope = "admin" | "agent" | "ask" | "inference" | "monitor" | "render" | "tts" | "maintenance";

export interface KeyNeed {
  scope: KeyScope;
  /** Lifetime at mint. */
  ttlSeconds: number;
  /** Name of the credential file and of the `LoadCredential=` entry. */
  credential: string;
}

export interface OpKey {
  alias: string;
  scope: string;
  status: "active" | "expired" | "revoked";
  expiresAt: string | null;
}

export const OP_ALIAS_PREFIX = "op-";

export function keyAlias(runId: string, generation: number): string {
  return `${OP_ALIAS_PREFIX}${runId}-k${generation}`;
}

export function runOfAlias(alias: string): string | null {
  const m = /^op-([a-z0-9-]+)-k\d+$/.exec(alias);
  return m === null ? null : m[1]!;
}

export function credentialPath(runRoot: string, runId: string, credential: string): string {
  return `${runRoot}/${runId}/${credential}`;
}

export class KeyBroker {
  constructor(
    private readonly host: OpHost,
    readonly runRoot = "/run/m5-op",
  ) {}

  private async root(op: string, args: readonly string[], timeoutMs = 60_000): Promise<{ result: string | null; stdout: string }> {
    const res = await this.host.run("/bin/sh", ["-s", "--", op, ...args], { root: true, input: rootScript(this.runRoot), timeoutMs });
    if (res.code !== 0 && /password is required|a terminal is required/i.test(res.stderr)) throw new OpError("SUDO_EXPIRED");
    return { result: rootResult(res.stdout), stdout: res.stdout };
  }

  /** Mint a key; returns its alias. A failed or ambiguous mint revokes the alias before throwing. */
  async mint(runId: string, generation: number, need: KeyNeed): Promise<string> {
    const alias = keyAlias(runId, generation);
    const { result } = await this.root("mint", [runId, alias, need.scope, String(need.ttlSeconds), need.credential], 90_000);
    if (result === "OK") return alias;
    if (result === "GATEWAY_NO_PID") throw new OpError("GATEWAY_NO_PID");
    // The CLI may have stored the key before failing; make sure no orphan survives.
    await this.revoke(alias).catch(() => false);
    if (result === "KEY_MINT_CHDIR") throw new OpError("KEY_MINT_CHDIR");
    if (result === "KEY_OUTPUT_INVALID") throw new OpError("KEY_OUTPUT_INVALID");
    throw new OpError("KEY_MINT_FAILED");
  }

  /** True when revoked now or already absent. */
  async revoke(alias: string): Promise<boolean> {
    const { result } = await this.root("revoke", [alias]);
    if (result === "GATEWAY_NO_PID") throw new OpError("GATEWAY_NO_PID");
    return result === "REVOKED" || result === "ABSENT";
  }

  async inventory(): Promise<OpKey[]> {
    const { stdout, result } = await this.root("inventory", []);
    if (result === "GATEWAY_NO_PID") throw new OpError("GATEWAY_NO_PID");
    if (result !== null) throw new OpError("KEY_INVENTORY_FAILED");
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new OpError("KEY_INVENTORY_FAILED");
    }
    const keys = (parsed as { keys?: unknown }).keys;
    if (!Array.isArray(keys)) throw new OpError("KEY_INVENTORY_FAILED");
    // Only op-* keys are kept; nothing about other credentials leaves this function.
    const now = this.host.now();
    return keys.flatMap((k: unknown) => {
      const r = k as { alias?: unknown; scope?: unknown; expiresAt?: unknown; revokedAt?: unknown };
      if (typeof r.alias !== "string" || !r.alias.startsWith(OP_ALIAS_PREFIX)) return [];
      const expiresAt = typeof r.expiresAt === "string" ? r.expiresAt : null;
      const expiresMs = expiresAt === null ? Number.POSITIVE_INFINITY : Date.parse(expiresAt);
      // An unparseable expiry counts as active, so the key is still revoked and never silently skipped.
      const status: OpKey["status"] =
        typeof r.revokedAt === "string" && r.revokedAt !== "" ? "revoked"
          : Number.isFinite(expiresMs) && expiresMs <= now ? "expired"
            : "active";
      return [{
        alias: r.alias,
        scope: typeof r.scope === "string" ? r.scope : "?",
        status,
        expiresAt,
      }];
    });
  }

  /** Active op keys of one run. */
  async activeForRun(runId: string): Promise<OpKey[]> {
    return (await this.inventory()).filter((k) => k.status === "active" && runOfAlias(k.alias) === runId);
  }

  async hasKeyFile(runId: string, credential: string): Promise<boolean> {
    return (await this.root("has-key", [runId, credential])).result === "PRESENT";
  }

  async removeKeyFile(runId: string, credential: string): Promise<void> {
    if ((await this.root("remove-key", [runId, credential])).result !== "OK") throw new OpError("KEY_REVOKE_FAILED");
  }

  async removeRunDir(runId: string): Promise<void> {
    await this.root("remove-run", [runId]);
  }

  async runDirs(): Promise<string[]> {
    const { stdout } = await this.root("list-runs", []);
    return stdout.split("\n").filter((l) => /^[a-z0-9-]+$/.test(l));
  }

  /**
   * Revoke every active key of a run and prove none is left. Returns the aliases revoked.
   * Throws KEY_REVOKE_FAILED when any stays active.
   */
  async revokeRun(runId: string): Promise<string[]> {
    const active = await this.activeForRun(runId);
    const revoked: string[] = [];
    for (const key of active) {
      if (await this.revoke(key.alias)) revoked.push(key.alias);
    }
    if ((await this.activeForRun(runId)).length > 0) throw new OpError("KEY_REVOKE_FAILED");
    return revoked;
  }
}
