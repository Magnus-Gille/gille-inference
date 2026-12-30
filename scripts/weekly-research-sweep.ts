#!/usr/bin/env tsx
/**
 * weekly-research-sweep.ts — Job B: weekly EN+ZH research sweep (runs ON the M5 box).
 *
 * Goal: surface newly-published techniques for running the SMARTEST models as FAST as possible on
 * THIS box (AMD Strix Halo / Radeon 8060S, llama.cpp-Vulkan, quantization, speculative decoding,
 * MoE serving, long context). It uses only local models; no frontier tokens are spent.
 *
 * Every model call goes through the authenticated, admitted gateway (INFER-566 / ADR-010), never to
 * llama-swap, so the sweep takes no GPU lease and yields to other traffic and maintenance windows.
 * Each call sends X-Content-Capture: none, and the run stops if the gateway does not confirm it: a
 * captured sweep would be sampled as real owner traffic by the nightly replay.
 *
 * Pipeline: for each curated bilingual query → the deep-research pipeline, in this process, with the
 * local brain → collect the popular summaries → one synthesis pass → a structured "stuff we should
 * try" proposal list (proposals.json + proposals.md). deploy/research-sweep-weekly.sh then publishes
 * the proposals to Heimdall (post-research-sweep-panel.ts). Runbook: docs/weekly-research-sweep-runbook.md.
 *
 * USAGE   tsx scripts/weekly-research-sweep.ts [--dry-run] [--smoke] [--max N]
 *   --dry-run  print the query set; run no research and no synthesis.
 *   --smoke    one query at quick depth, to prove the path; writes to directories ending in -smoke.
 *
 * ENV
 *   RESEARCH_GATEWAY_URL   the gateway listener, ending in /v1 (loopback or Tailscale address)
 *   RESEARCH_API_KEY_FILE  mode-0600 file holding the job's own key, or RESEARCH_API_KEY
 *   RESEARCH_PLANNER_MODEL / RESEARCH_DISTILL_MODEL / RESEARCH_SYNTH_MODEL   (see deep-research-config)
 *   SEARCH_PROVIDER        ddgs    READER_PROVIDER  jina   (see runbook prerequisite)
 *   RESEARCH_SWEEP_MAX_QUERIES  6   (cap queries per run; rotates weekly by ISO-week)
 *   RESEARCH_SWEEP_OUT     ./data/research-sweep
 *   RESEARCH_OUTPUT_DIR    ./data/research   (per-query reports)
 *   RESEARCH_CALL_TIMEOUT_MS  600000
 *   SYNTH_MAX_TOKENS       4000
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { loadConfig } from "../src/homeserver/config.js";
import { buildResearchDeps, runCli } from "../src/homeserver/deep-research-cli.js";
import { SYNTHESIS_FAILED_BODY } from "../src/homeserver/deep-research.js";
import { loadDeepResearchConfig, type DeepResearchConfig } from "../src/homeserver/deep-research-config.js";
import type { ChatFn, ResearchDepth, ResearchDeps } from "../src/homeserver/deep-research-types.js";
import {
  CaptureSuppressionError,
  JobAuthError,
  JobBusyError,
  MAX_CONSECUTIVE_BLOCKED_CALLS,
  callJobChat,
  checkJobGateway,
  cooldownAfterMs,
  resolveGatewayJobTarget,
  retryWhileBusy,
  sleepMs,
  type GatewayJobTarget,
} from "../src/homeserver/gateway-job-client.js";
import { parseProposals, type ResearchProposal } from "../src/homeserver/research-proposals.js";

const BASE_OUT_DIR = process.env["RESEARCH_SWEEP_OUT"] ?? "./data/research-sweep";
const CALL_TIMEOUT_MS = Number(process.env["RESEARCH_CALL_TIMEOUT_MS"] ?? 600_000);
const SYNTH_MAX_TOKENS = Number(process.env["SYNTH_MAX_TOKENS"] ?? 4000);

const log = (m: string): void => console.log(`[sweep ${new Date().toISOString()}] ${m}`);

/**
 * Curated bilingual query set. Each theme has an English and a Chinese query — the deep-research
 * harness has no region/lang flag, so Chinese coverage comes from writing the query in Chinese.
 * Phrased to favor 2026/recent work while still surfacing durable techniques.
 */
export const QUERY_SET: { theme: string; en: string; zh: string }[] = [
  {
    theme: "strix-halo-llamacpp",
    en: "Latest 2026 benchmarks and tuning tips for running LLM inference on AMD Strix Halo / Ryzen AI Max (Radeon 8060S) with llama.cpp Vulkan and ROCm — tokens/sec, flash-attention, batch size",
    zh: "2026年 AMD Strix Halo 锐龙 AI Max 核显 Radeon 8060S 使用 llama.cpp Vulkan/ROCm 运行大模型推理的最新性能优化与跑分技巧",
  },
  {
    theme: "quantization",
    en: "Newest GGUF quantization methods 2026 that preserve quality at small size (imatrix, IQ-quants, AWQ, dynamic/2-bit) and how they affect llama.cpp inference speed and accuracy",
    zh: "2026年最新的 GGUF 量化方法（imatrix、IQ 量化、AWQ、动态低比特）在保持精度的同时如何影响 llama.cpp 推理速度",
  },
  {
    theme: "speculative-decoding",
    en: "Speculative / draft-model / EAGLE / Medusa decoding for llama.cpp in 2026 — practical speedups, which draft models, how to configure on consumer GPUs",
    zh: "2026年 llama.cpp 的投机解码 / 草稿模型 / EAGLE / Medusa 推理加速实践，如何选择草稿模型与配置",
  },
  {
    theme: "moe-serving",
    en: "Serving Mixture-of-Experts (MoE) open-weight models efficiently on a single consumer GPU in 2026 — offloading, expert routing, memory tricks for models like Qwen3 / gpt-oss",
    zh: "2026年在单张消费级显卡上高效部署 MoE 专家混合开源模型的方法（专家卸载、内存优化、Qwen3/gpt-oss 等）",
  },
  {
    theme: "small-strong-models",
    en: "Best new small open-weight LLMs of 2026 (under ~30B) that punch above their weight on coding and reasoning, available as GGUF",
    zh: "2026年最值得关注的小参数（30B 以下）开源大模型，在代码与推理上表现出色且有 GGUF 版本",
  },
  {
    theme: "long-context-kv",
    en: "Techniques in 2026 to extend context length and shrink KV-cache memory for local llama.cpp inference (KV quantization, sliding window, context shifting)",
    zh: "2026年本地 llama.cpp 推理中扩展上下文长度并压缩 KV 缓存显存的技术（KV 量化、滑动窗口、上下文偏移）",
  },
  {
    theme: "llama-swap-routing",
    en: "Latest llama.cpp server, llama-swap and local-LLM orchestration/routing features in 2026 for serving multiple models on one box with fast model switching",
    zh: "2026年 llama.cpp server、llama-swap 及本地大模型编排路由的新特性，在一台机器上服务多模型并快速切换",
  },
];

/** ISO week number (1-53) — used to rotate which queries run each week. */
export function isoWeek(d: Date): number {
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  return Math.ceil(((date.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
}

/** Flatten the themed set to individual queries, rotated by week so the box covers all themes over time. */
export function selectQueries(maxQueries: number, week: number): { theme: string; lang: "en" | "zh"; query: string }[] {
  const flat = QUERY_SET.flatMap((t) => [
    { theme: t.theme, lang: "en" as const, query: t.en },
    { theme: t.theme, lang: "zh" as const, query: t.zh },
  ]);
  if (maxQueries >= flat.length) return flat;
  const start = (week * maxQueries) % flat.length;
  const out: typeof flat = [];
  for (let i = 0; i < maxQueries; i++) out.push(flat[(start + i) % flat.length]!);
  return out;
}

/** The synthesis instruction fed to the local model (pure → testable). */
export function buildSynthPrompt(summaries: { theme: string; query: string; text: string }[]): string {
  const corpus = summaries
    .map((s, i) => `--- SOURCE ${i + 1} [${s.theme}] (query: ${s.query}) ---\n${s.text.slice(0, 4000)}`)
    .join("\n\n");
  return [
    "You are an inference-optimization analyst for a home AI server: an AMD Strix Halo box",
    "(Radeon 8060S, 64 GB GPU VRAM) running open-weight LLMs as GGUF via llama.cpp (Vulkan) behind",
    "llama-swap. Below are distilled research summaries about running smarter models faster on this",
    "class of hardware.",
    "",
    "From them, produce a concrete, deduplicated list of THINGS WE SHOULD TRY on this box. Each item",
    "must be actionable on llama.cpp/llama-swap with our hardware. Prefer recent, high-impact ideas.",
    "",
    'Output ONLY a JSON array, each element: {"title": short name, "idea": what to do concretely,',
    '"rationale": why it helps speed and/or intelligence on THIS box, "expectedGain": one of',
    '"speed"|"intelligence"|"both", "effort": one of "S"|"M"|"L", "sources": [urls from the summaries]}.',
    "No prose outside the JSON array. 5-12 items.",
    "",
    corpus,
  ].join("\n");
}

/** The gateway and key for the sweep's calls (INFER-566 / ADR-010). */
export function resolveSweepTarget(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  opts?: { backendBaseUrl?: string },
): GatewayJobTarget {
  return resolveGatewayJobTarget({
    envPrefix: "RESEARCH",
    job: "research-sweep",
    args,
    onBoxGatewayPort: Number(env["HOMESERVER_PORT"] ?? 8080),
    env,
    backendBaseUrl: opts?.backendBaseUrl,
  });
}

/** What went wrong with a call, without any text from a response body: the system journal is shared. */
function callFailureClass(err: unknown): string {
  if (err instanceof CaptureSuppressionError) return err.message; // fixed text and a status
  const status = err instanceof Error ? /^HTTP \d{3}/.exec(err.message)?.[0] : undefined;
  if (status !== undefined) return status;
  return err instanceof JobBusyError ? "gateway unreachable" : errorClass(err);
}

function errorClass(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" || typeof code === "number" ? String(code) : err instanceof Error ? err.name : "unknown";
}

export interface SweepChat {
  forModel: (model: string) => ChatFn;
  /** Why no further call will be made; null while the gateway is usable. */
  stopped: () => Error | null;
}

/**
 * The sweep's model calls. The research pipeline turns a failed call into an empty stage and carries
 * on, so a fault that no later call can cure is remembered here: later calls then fail at once, and
 * the sweep stops when it sees `stopped()`.
 */
export function makeSweepChat(
  target: GatewayJobTarget,
  opts: { timeoutMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): SweepChat {
  let stop: Error | null = null;
  let consecutiveBusy = 0;
  let cooldownMs = 0;
  const sleep = opts.sleep ?? sleepMs;
  const forModel = (model: string): ChatFn => async (req) => {
    if (stop !== null) throw stop;
    // The last Retry-After of a call that stayed busy also covers the next call to the same gateway.
    if (cooldownMs > 0) await sleep(cooldownMs);
    cooldownMs = 0;
    const body = {
      model,
      messages: [
        ...(req.system ? [{ role: "system", content: req.system }] : []),
        { role: "user", content: req.prompt },
      ],
      max_tokens: req.maxTokens,
      temperature: req.temperature ?? 0,
      ...(req.reasoningEffort !== undefined ? { reasoning_effort: req.reasoningEffort } : {}),
    };
    try {
      const answer = await retryWhileBusy(
        () => callJobChat(target, body, { job: "research-sweep", timeoutMs: opts.timeoutMs ?? CALL_TIMEOUT_MS }, async (resp) => {
          const data = (await resp.json()) as {
            model?: string;
            choices?: { message?: { content?: string } }[];
            usage?: { prompt_tokens?: number; completion_tokens?: number };
          };
          return {
            text: data.choices?.[0]?.message?.content ?? "",
            promptTokens: data.usage?.prompt_tokens ?? 0,
            completionTokens: data.usage?.completion_tokens ?? 0,
            model: data.model || model,
          };
        }),
        { sleep },
      );
      consecutiveBusy = 0;
      return answer;
    } catch (err) {
      consecutiveBusy = err instanceof JobBusyError ? consecutiveBusy + 1 : 0;
      cooldownMs = cooldownAfterMs(err);
      const fatal = err instanceof CaptureSuppressionError || err instanceof JobAuthError;
      const failure = new Error(callFailureClass(err));
      if (fatal || consecutiveBusy >= MAX_CONSECUTIVE_BLOCKED_CALLS) stop = failure;
      // The pipeline drops the reason of a failed call, so it is logged here.
      log(`  ${model} call failed: ${failure.message}`);
      throw failure;
    }
  };
  return { forModel, stopped: () => stop };
}

/**
 * The pipeline's ports for one sweep. The pipeline's own log carries model-written queries and page
 * addresses, which do not belong in the system journal, so stages and error classes are logged instead.
 */
function sweepDeps(config: DeepResearchConfig, chat: SweepChat): ResearchDeps {
  const deps = buildResearchDeps(config, { brain: "local" }, { localChat: chat.forModel });
  const logged = async <T>(what: string, call: () => Promise<T>): Promise<T> => {
    // The pipeline goes on after a failed call; without a gateway nothing more is fetched for it.
    const stopped = chat.stopped();
    if (stopped !== null) throw stopped;
    try {
      return await call();
    } catch (err) {
      log(`  ${what} failed (${errorClass(err)})`);
      throw err;
    }
  };
  return {
    ...deps,
    search: { name: deps.search.name, search: (query) => logged("search", () => deps.search.search(query)) },
    read: { name: deps.read.name, read: (url) => logged("page read", () => deps.read.read(url)) },
    onProgress: (p) => log(`  ${p.stage} ${p.iteration}: ${p.detail}`),
  };
}

/** A summary shorter than this means that its last model call failed. */
const MIN_SUMMARY_CHARS = 200;

/**
 * Delete a previous run's proposals.json from outDir, if present (#230 review). Without this, a
 * run that fails AFTER a prior run succeeded leaves last week's file in place — the poster then
 * republishes stale-but-valid data as if this run succeeded too, exactly the invisible-failure
 * this pipeline exists to prevent. No-op if there is nothing to clear.
 */
export function clearStaleOutput(outDir: string): void {
  const path = join(outDir, "proposals.json");
  if (existsSync(path)) rmSync(path);
}

/** Render the human-readable proposals + report markdown (pure). */
export function renderProposalsMarkdown(proposals: ResearchProposal[], dateIso: string): string {
  const lines = [`# Stuff we should try — M5 research sweep (${dateIso.slice(0, 10)})`, ""];
  if (proposals.length === 0) lines.push("_No proposals synthesized this week._");
  for (const p of proposals) {
    lines.push(`## ${p.title}  \`${p.expectedGain}\` · effort ${p.effort}`);
    lines.push("");
    lines.push(p.idea);
    if (p.rationale) lines.push("", `_Why:_ ${p.rationale}`);
    if (p.sources.length) lines.push("", `Sources: ${p.sources.map((u) => `<${u}>`).join(" ")}`);
    lines.push("");
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const maxIdx = args.indexOf("--max");
  const smoke = args.includes("--smoke");
  const maxQueries = smoke ? 1 : Number((maxIdx >= 0 ? args[maxIdx + 1] : undefined) ?? process.env["RESEARCH_SWEEP_MAX_QUERIES"] ?? 6);
  const depth: ResearchDepth = smoke ? "quick" : "thorough";
  const week = isoWeek(new Date());
  const queries = selectQueries(maxQueries, week);

  if (dryRun) {
    for (const q of queries) console.log(`DRY-RUN [${q.lang}] ${q.theme}: ${q.query}`);
    return;
  }

  // A smoke run never touches the weekly results, however it is started.
  const suffix = smoke ? "-smoke" : "";
  const outDir = `${BASE_OUT_DIR}${suffix}`;

  // Invalidate any previous run's output BEFORE attempting this one (#230 review) — a fail panel
  // must reflect THIS run's failure, not stale prior success.
  mkdirSync(outDir, { recursive: true });
  clearStaleOutput(outDir);

  const target = resolveSweepTarget(args, process.env, { backendBaseUrl: loadConfig().lmStudioBaseUrl });
  const config = loadDeepResearchConfig();
  log(`research sweep — week ${week}, ${queries.length} queries, synth=${config.synthModel}, endpoint=${target.baseUrl}`);
  const models = [...new Set([config.plannerModel, config.distillModel, config.synthModel])];
  await retryWhileBusy(() => checkJobGateway(target, models, "RESEARCH_GATEWAY_URL"));
  const chat = makeSweepChat(target);

  // 1) Run deep-research per query, collect popular summaries.
  const summaries: { theme: string; query: string; text: string }[] = [];
  for (const q of queries) {
    log(`── researching [${q.lang}] ${q.theme} ──`);
    try {
      const out = await runCli(
        { query: q.query, depth, brain: "local", nowIso: new Date().toISOString(), outputDir: `${config.outputDir}${suffix}` },
        // No ledger: this job must not need write access to the live database.
        { deps: sweepDeps(config, chat) },
      );
      const text = readFileSync(out.popularPath, "utf8");
      // The pipeline writes a summary even of a report that failed, so its length alone proves nothing.
      const synthesized = !readFileSync(out.reportPath, "utf8").includes(SYNTHESIS_FAILED_BODY);
      if (out.stats.claimsExtracted > 0 && synthesized && text.trim().length >= MIN_SUMMARY_CHARS) {
        summaries.push({ theme: q.theme, query: q.query, text });
        log(`  collected ${out.popularPath}`);
      } else {
        log(`  no usable summary in ${out.popularPath}`);
      }
    } catch (err) {
      log(`  research failed (${errorClass(err)})`);
    }
    const stopped = chat.stopped();
    if (stopped !== null) throw new Error(`stopping the sweep, the gateway cannot be used: ${stopped.message}`);
  }

  if (summaries.length === 0) {
    log("no research summaries collected — aborting synthesis (check the search/reader prerequisite).");
    process.exit(1);
  }

  // 2) One LOCAL synthesis pass → proposals.
  log(`synthesizing proposals from ${summaries.length} summaries via ${config.synthModel} …`);
  const answer = await chat.forModel(config.synthModel)({
    prompt: buildSynthPrompt(summaries),
    maxTokens: SYNTH_MAX_TOKENS,
    temperature: 0.2,
  });
  const proposals = parseProposals(answer.text);
  log(`parsed ${proposals.length} proposal(s).`);

  // 3) Write artifacts (proposals.json for the panel; markdown for people).
  const nowIso = new Date().toISOString();
  writeFileSync(join(outDir, "proposals.json"), JSON.stringify({ generatedAt: nowIso, week, queries, proposals }, null, 2));
  const md = renderProposalsMarkdown(proposals, nowIso);
  writeFileSync(join(outDir, "proposals.md"), md);
  // Dated copy, so earlier weeks stay readable.
  writeFileSync(join(outDir, `m5-research-sweep-${nowIso.slice(0, 10)}.md`), md);
  log(`wrote proposals.json + proposals.md to ${outDir}. Run post-research-sweep-panel.ts to publish.`);
  // The panel reports an empty list as a failed sweep; a smoke run has only this exit code.
  if (proposals.length === 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? (err.stack ?? err.message) : err);
    process.exit(1);
  });
}
