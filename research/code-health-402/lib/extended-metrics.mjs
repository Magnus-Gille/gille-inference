import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const EXTENDED_METRICS_SCHEMA = 'code-health-extended-v1';
export const GOD_FILE_LINE_THRESHOLD = 1000;
const HOTSPOT_WINDOW_DAYS = 30;
const TOP_LIMIT = 10;
const MAX_CYCLES = 20;

function percentile(sortedAsc, p) {
  if (sortedAsc.length === 0) return null;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1));
  return sortedAsc[idx];
}

function median(sortedAsc) {
  if (sortedAsc.length === 0) return null;
  const mid = Math.floor(sortedAsc.length / 2);
  return sortedAsc.length % 2 === 1
    ? sortedAsc[mid]
    : Math.round((sortedAsc[mid - 1] + sortedAsc[mid]) / 2);
}

/**
 * Count logical lines with `wc -l` parity for trailing-newline files:
 * "" -> 0, "a\n" -> 1, "a\nb" -> 2, "a\nb\n" -> 2.
 */
export function countLines(content) {
  if (!content || content.length === 0) return 0;
  const normalized = content.endsWith('\n') ? content.slice(0, -1) : content;
  if (normalized.length === 0) return 1;
  return normalized.split('\n').length;
}

/**
 * Resolve relative ESM import specifiers (including TypeScript `.js` -> `.ts` convention)
 * against the known set of source files.
 */
export function resolveRelativeImport(fromRel, specifier, knownFiles) {
  if (!specifier || !specifier.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), specifier));
  const candidates = [base];
  if (base.endsWith('.js')) {
    candidates.push(`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.tsx`, `${base.slice(0, -3)}.mjs`);
  } else if (base.endsWith('.mjs')) {
    candidates.push(`${base.slice(0, -4)}.mts`, `${base.slice(0, -4)}.ts`);
  } else if (!path.posix.extname(base)) {
    candidates.push(`${base}.ts`, `${base}.tsx`, `${base}.mjs`, `${base}.js`, `${base}/index.ts`, `${base}/index.js`);
  }
  for (const c of candidates) {
    if (knownFiles.has(c)) return c;
  }
  return null;
}

/**
 * Zero-dependency lexer that strips comments (`//`, `/* ... *\/`) and replaces non-module
 * string/template literal bodies with spaces while keeping statement structure intact,
 * then extracts only runtime static relative `import` / `export ... from` specifiers.
 *
 * Runs cleanly in dependency-free Node environments (no `node_modules/typescript` required).
 */
function stripComments(source) {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    // Line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      out += ' ';
      continue;
    }
    // Single- or double-quoted string literal (preserve intact so module specifiers remain readable)
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < n) {
        const c = source[i];
        out += c;
        i += 1;
        if (c === '\\' && i < n) {
          out += source[i];
          i += 1;
        } else if (c === quote || c === '\n') {
          break;
        }
      }
      continue;
    }
    // Template literal (blank out contents so embedded `import` examples are never matched)
    if (ch === '`') {
      out += '``';
      i += 1;
      while (i < n) {
        const c = source[i];
        i += 1;
        if (c === '\\' && i < n) {
          i += 1;
        } else if (c === '\n') {
          out += '\n';
        } else if (c === '`') {
          break;
        }
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function hasRuntimeNamedBinding(namedBlock) {
  const items = namedBlock
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  if (items.length === 0) return false;
  return items.some(item => !/^type\s+/.test(item));
}

/**
 * Parse runtime static relative imports and re-exports using a zero-dependency scanner.
 * Ignores comments, string/template literals, `import type`, `export type`, and named-only
 * type imports/exports (e.g. `import { type Foo } from './bar.js'`).
 */
export function extractRelativeImports(fromRel, content, knownFiles) {
  const targets = new Set();
  const stripped = stripComments(content);

  // Match top-level import/export statements starting at line start or after `;`.
  // 1) Side-effect import: `import './foo.js'`
  const sideEffectRe = /(?:^|[\n;])[ \t]*import[ \t]+['"]([^'"\n]+)['"]/g;
  let m;
  while ((m = sideEffectRe.exec(stripped)) !== null) {
    const target = resolveRelativeImport(fromRel, m[1], knownFiles);
    if (target && target !== fromRel) targets.add(target);
  }

  // 2) `import <clause> from './foo.js'`
  const importFromRe = /(?:^|[\n;])[ \t]*import[ \t]+([^;'"\n][^;'"]*?)[ \t]+from[ \t]+['"]([^'"\n]+)['"]/g;
  while ((m = importFromRe.exec(stripped)) !== null) {
    const clause = m[1].trim();
    const spec = m[2];
    if (/^type(?:\s|\{)/.test(clause)) continue;
    // Named-only import: `{ ... }` without a default binding before `{`
    if (clause.startsWith('{') && clause.endsWith('}')) {
      if (!hasRuntimeNamedBinding(clause.slice(1, -1))) continue;
    }
    const target = resolveRelativeImport(fromRel, spec, knownFiles);
    if (target && target !== fromRel) targets.add(target);
  }

  // 3) `export <clause> from './foo.js'`
  const exportFromRe = /(?:^|[\n;])[ \t]*export[ \t]+([^;'"\n][^;'"]*?)[ \t]+from[ \t]+['"]([^'"\n]+)['"]/g;
  while ((m = exportFromRe.exec(stripped)) !== null) {
    const clause = m[1].trim();
    const spec = m[2];
    if (/^type(?:\s|\{|\*)/.test(clause)) continue;
    if (clause.startsWith('{') && clause.endsWith('}')) {
      if (!hasRuntimeNamedBinding(clause.slice(1, -1))) continue;
    }
    const target = resolveRelativeImport(fromRel, spec, knownFiles);
    if (target && target !== fromRel) targets.add(target);
  }

  return [...targets].sort();
}

/**
 * Tarjan strongly connected components over a directed adjacency map.
 * Returns sorted cycles (SCCs of size >= 2).
 */
export function findImportCycles(adjacency) {
  let index = 0;
  const stack = [];
  const onStack = new Set();
  const indices = new Map();
  const lowlink = new Map();
  const cycles = [];

  function strongConnect(node) {
    indices.set(node, index);
    lowlink.set(node, index);
    index += 1;
    stack.push(node);
    onStack.add(node);

    for (const next of adjacency.get(node) ?? []) {
      if (!indices.has(next)) {
        strongConnect(next);
        lowlink.set(node, Math.min(lowlink.get(node), lowlink.get(next)));
      } else if (onStack.has(next)) {
        lowlink.set(node, Math.min(lowlink.get(node), indices.get(next)));
      }
    }

    if (lowlink.get(node) === indices.get(node)) {
      const component = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        component.push(w);
      } while (w !== node);
      if (component.length >= 2) {
        component.sort();
        cycles.push(component);
      }
    }
  }

  for (const node of [...adjacency.keys()].sort()) {
    if (!indices.has(node)) strongConnect(node);
  }
  cycles.sort((a, b) => a[0].localeCompare(b[0]));
  return cycles;
}

/**
 * Compute file-size / god-file metrics, coupling / circular dependencies, and hotspots
 * from an explicit in-memory map of `{ [relPath]: sourceText }` plus optional churn & complexity.
 */
export function computeStaticExtendedMetrics({
  files,
  churnByFile = new Map(),
  churnAvailable = true,
  churnReason = null,
  complexByFile = null,
}) {
  const knownFiles = new Set(Object.keys(files));
  const lineCounts = [];
  const fileStats = [];
  const adjacency = new Map();
  const fanInCounts = new Map();

  for (const rel of knownFiles) {
    fanInCounts.set(rel, 0);
  }

  for (const [rel, content] of Object.entries(files)) {
    const lines = countLines(content);
    lineCounts.push(lines);
    const imports = extractRelativeImports(rel, content, knownFiles);
    adjacency.set(rel, imports);
    for (const target of imports) {
      fanInCounts.set(target, (fanInCounts.get(target) ?? 0) + 1);
    }
    fileStats.push({
      path: rel,
      lines,
      fan_out: imports.length,
    });
  }

  const sortedLines = [...lineCounts].sort((a, b) => a - b);
  const filesOver1000 = fileStats.filter(f => f.lines > GOD_FILE_LINE_THRESHOLD).length;
  const largestFiles = [...fileStats]
    .sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path))
    .slice(0, TOP_LIMIT)
    .map(({ path: p, lines }) => ({ path: p, lines }));

  const cycles = findImportCycles(adjacency);
  const fanOutValues = fileStats.map(f => f.fan_out).sort((a, b) => a - b);
  const fanInValues = [...fanInCounts.values()].sort((a, b) => a - b);

  const topFanOut = [...fileStats]
    .sort((a, b) => b.fan_out - a.fan_out || a.path.localeCompare(b.path))
    .slice(0, TOP_LIMIT)
    .map(({ path: p, fan_out }) => ({ path: p, fan_out }));

  const topFanIn = [...fanInCounts.entries()]
    .map(([p, fan_in]) => ({ path: p, fan_in }))
    .sort((a, b) => b.fan_in - a.fan_in || a.path.localeCompare(b.path))
    .slice(0, TOP_LIMIT);

  const hotspots = churnAvailable
    ? {
        status: 'measured',
        reason: null,
        window_days: HOTSPOT_WINDOW_DAYS,
        scoring_basis: complexByFile ? 'commits_30d_x_complex_functions' : 'commits_30d_x_lines',
        top_hotspots: fileStats
          .map(({ path: p, lines }) => {
            const commits30d = churnByFile.get(p) ?? 0;
            const complexCount = complexByFile ? (complexByFile.get(p) ?? 0) : null;
            const score = complexCount !== null ? commits30d * Math.max(1, complexCount) : commits30d * lines;
            return {
              path: p,
              commits_30d: commits30d,
              lines,
              complex_functions: complexCount,
              score,
            };
          })
          .filter(row => row.commits_30d > 0)
          .sort((a, b) => b.score - a.score || b.commits_30d - a.commits_30d || a.path.localeCompare(b.path))
          .slice(0, TOP_LIMIT),
      }
    : {
        status: 'unknown',
        reason: churnReason ?? 'git-history-unavailable',
        window_days: HOTSPOT_WINDOW_DAYS,
        scoring_basis: null,
        top_hotspots: [],
      };

  return {
    file_size: {
      status: 'measured',
      threshold_lines: GOD_FILE_LINE_THRESHOLD,
      total_files: fileStats.length,
      files_over_1000_lines: filesOver1000,
      max_lines: sortedLines.length ? sortedLines[sortedLines.length - 1] : 0,
      p95_lines: percentile(sortedLines, 95) ?? 0,
      largest_files: largestFiles,
    },
    hotspots,
    coupling: {
      status: 'measured',
      total_modules: fileStats.length,
      cycle_count: cycles.length,
      cycles: cycles.slice(0, MAX_CYCLES),
      max_fan_out: fanOutValues.length ? fanOutValues[fanOutValues.length - 1] : 0,
      p95_fan_out: percentile(fanOutValues, 95) ?? 0,
      max_fan_in: fanInValues.length ? fanInValues[fanInValues.length - 1] : 0,
      p95_fan_in: percentile(fanInValues, 95) ?? 0,
      top_fan_out: topFanOut,
      top_fan_in: topFanIn,
    },
  };
}

function extractRunDurationMs(run) {
  if (!run || typeof run !== 'object') return null;
  if (typeof run.duration_ms === 'number' && Number.isFinite(run.duration_ms) && run.duration_ms >= 0) {
    return run.duration_ms;
  }
  if (typeof run.run_started_at === 'string' && typeof run.updated_at === 'string') {
    const ms = Date.parse(run.updated_at) - Date.parse(run.run_started_at);
    if (Number.isFinite(ms) && ms >= 0) return ms;
  }
  if (Array.isArray(run.jobs) && run.jobs.length > 0) {
    let minStart = Number.POSITIVE_INFINITY;
    let maxEnd = Number.NEGATIVE_INFINITY;
    for (const job of run.jobs) {
      if (!job || typeof job !== 'object') continue;
      if (typeof job.started_at !== 'string' || typeof job.completed_at !== 'string') continue;
      const s = Date.parse(job.started_at);
      const e = Date.parse(job.completed_at);
      if (Number.isFinite(s) && Number.isFinite(e) && e >= s) {
        if (s < minStart) minStart = s;
        if (e > maxEnd) maxEnd = e;
      }
    }
    if (Number.isFinite(minStart) && Number.isFinite(maxEnd) && maxEnd >= minStart) {
      return maxEnd - minStart;
    }
  }
  return null;
}

function extractRunAttempt(run) {
  if (!run || typeof run !== 'object') return null;
  if (Number.isInteger(run.latest_attempt) && run.latest_attempt >= 1) return run.latest_attempt;
  if (Number.isInteger(run.run_attempt) && run.run_attempt >= 1) return run.run_attempt;
  return null;
}

/**
 * Compute CI test suite speed and rerun/flakiness rate from enumerated CI runs.
 * Fails closed to `status: "unknown"` when no timed runs or valid attempt counts exist.
 */
export function computeTestSpeedAndFlakiness(ciRuns) {
  if (!Array.isArray(ciRuns) || ciRuns.length === 0) {
    return {
      status: 'unknown',
      reason: 'not-collected',
      sample_runs: 0,
      timed_runs: 0,
      median_duration_ms: null,
      p95_duration_ms: null,
      rerun_count: null,
      rerun_rate: null,
    };
  }
  const durations = [];
  let attemptSampled = 0;
  let rerunCount = 0;
  for (const run of ciRuns) {
    if (!run || typeof run !== 'object') continue;
    const attempt = extractRunAttempt(run);
    if (attempt !== null) {
      attemptSampled += 1;
      if (attempt > 1) rerunCount += 1;
    }
    const ms = extractRunDurationMs(run);
    if (ms !== null) durations.push(ms);
  }
  if (durations.length === 0 || attemptSampled === 0) {
    return {
      status: 'unknown',
      reason: durations.length === 0 ? 'no-timed-runs' : 'no-attempt-metadata',
      sample_runs: ciRuns.length,
      timed_runs: durations.length,
      median_duration_ms: null,
      p95_duration_ms: null,
      rerun_count: null,
      rerun_rate: null,
    };
  }
  durations.sort((a, b) => a - b);
  return {
    status: 'measured',
    reason: null,
    sample_runs: attemptSampled,
    timed_runs: durations.length,
    median_duration_ms: median(durations),
    p95_duration_ms: percentile(durations, 95),
    rerun_count: rerunCount,
    rerun_rate: Number((rerunCount / attemptSampled).toFixed(4)),
  };
}

/**
 * Summarize pre-merge PR review findings (P0/P1/P2) from an explicit review ledger array.
 * Fails closed to `status: "unknown"` when no ledger is supplied or any entry lacks valid
 * non-negative integer counts for p0, p1, and p2 (never fabricates zero).
 */
export function computeReviewFindingsSummary(reviewEntries) {
  if (!Array.isArray(reviewEntries) || reviewEntries.length === 0) {
    return {
      status: 'unknown',
      reason: 'not-collected',
      reviewed_prs: 0,
      totals: null,
      blocking_per_pr: null,
    };
  }
  let p0 = 0;
  let p1 = 0;
  let p2 = 0;
  for (const entry of reviewEntries) {
    if (
      !entry || typeof entry !== 'object'
      || !Number.isInteger(entry.p0) || entry.p0 < 0
      || !Number.isInteger(entry.p1) || entry.p1 < 0
      || !Number.isInteger(entry.p2) || entry.p2 < 0
    ) {
      return {
        status: 'unknown',
        reason: 'invalid-review-entry',
        reviewed_prs: 0,
        totals: null,
        blocking_per_pr: null,
      };
    }
    p0 += entry.p0;
    p1 += entry.p1;
    p2 += entry.p2;
  }
  return {
    status: 'measured',
    reason: null,
    reviewed_prs: reviewEntries.length,
    totals: { p0, p1, p2 },
    blocking_per_pr: Number(((p0 + p1) / reviewEntries.length).toFixed(4)),
  };
}

function readTrackedSrcFiles(root) {
  const out = execFileSync('git', ['ls-files', '--', 'src/'], { cwd: root, encoding: 'utf8' }).trim();
  if (!out) return [];
  return out
    .split('\n')
    .filter(p => /\.(ts|tsx|mjs|js)$/.test(p) && !p.endsWith('.d.ts'));
}

function readChurnByFile(root, days = HOTSPOT_WINDOW_DAYS) {
  try {
    const shallow = execFileSync('git', ['rev-parse', '--is-shallow-repository'], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
    if (shallow === 'true') {
      return { available: false, reason: 'shallow-repository', map: new Map() };
    }
    const out = execFileSync(
      'git',
      ['log', `--since=${days}.days.ago`, '--name-only', '--pretty=format:', '--', 'src/'],
      { cwd: root, encoding: 'utf8' },
    );
    const map = new Map();
    for (const line of out.split('\n')) {
      const rel = line.trim();
      if (rel) map.set(rel, (map.get(rel) ?? 0) + 1);
    }
    return { available: true, reason: null, map };
  } catch {
    return { available: false, reason: 'git-log-failed', map: new Map() };
  }
}

/**
 * Collect the full `code-health-extended-v1` companion artifact for a repository root.
 */
export async function collectExtendedQualityMetrics({
  root,
  observedAt,
  ciRuns = null,
  complexByFile = null,
  reviewEntries = null,
}) {
  const relFiles = readTrackedSrcFiles(root);
  const files = {};
  for (const rel of relFiles) {
    try {
      files[rel] = await readFile(path.join(root, rel), 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      throw error;
    }
  }
  const churn = readChurnByFile(root, HOTSPOT_WINDOW_DAYS);
  const staticMetrics = computeStaticExtendedMetrics({
    files,
    churnByFile: churn.map,
    churnAvailable: churn.available,
    churnReason: churn.reason,
    complexByFile,
  });
  return {
    schema: EXTENDED_METRICS_SCHEMA,
    observed_at: observedAt,
    metrics: {
      ...staticMetrics,
      test_speed_and_flakiness: computeTestSpeedAndFlakiness(ciRuns),
      review_findings: computeReviewFindingsSummary(reviewEntries),
    },
  };
}
