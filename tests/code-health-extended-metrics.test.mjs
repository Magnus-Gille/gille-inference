import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  EXTENDED_METRICS_SCHEMA,
  collectExtendedQualityMetrics,
  computeReviewFindingsSummary,
  computeStaticExtendedMetrics,
  computeTestSpeedAndFlakiness,
  countLines,
  extractRelativeImports,
  findImportCycles,
} from '../research/code-health-402/lib/extended-metrics.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

describe('INFER-764 extended code-health metrics', () => {
  it('counts lines with wc -l parity for trailing newlines', () => {
    expect(countLines('')).toBe(0);
    expect(countLines('one')).toBe(1);
    expect(countLines('one\n')).toBe(1);
    expect(countLines('one\ntwo')).toBe(2);
    expect(countLines('one\ntwo\n')).toBe(2);
  });

  it('ignores type-only imports/exports, comments, and strings when building the import graph', () => {
    const known = new Set(['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts']);
    const content = [
      `import type { B } from './b.js';`,
      `import { type C } from './c.js';`,
      `export type { D } from './d.js';`,
      `// import { b } from './b.js';`,
      `const example = "import { c } from './c.js'";`,
      `export const x = 1;`,
      `import './e.js';`,
    ].join('\n');
    expect(extractRelativeImports('src/a.ts', content, known)).toEqual(['src/e.ts']);
  });

  it('computes file_size, hotspots, and coupling including circular dependency detection', () => {
    const bigFile = Array.from({ length: 1050 }, (_, i) => `export const x${i} = ${i};`).join('\n');
    const files = {
      'src/a.ts': `import { b } from './b.js';\nimport { big } from './big.js';\nexport const a = b + big;\n`,
      'src/b.ts': `import { a } from './a.js';\nexport const b = a;\n`,
      'src/big.ts': `${bigFile}\n`,
      'src/leaf.ts': `import type { A } from './a.js';\nexport const leaf = 1;\n`,
    };
    const churnByFile = new Map([
      ['src/big.ts', 12],
      ['src/a.ts', 4],
    ]);
    const complexByFile = new Map([
      ['src/big.ts', 5],
      ['src/a.ts', 1],
    ]);

    const res = computeStaticExtendedMetrics({ files, churnByFile, complexByFile });
    expect(res.file_size.total_files).toBe(4);
    expect(res.file_size.files_over_1000_lines).toBe(1);
    expect(res.file_size.max_lines).toBe(1050);
    expect(res.file_size.largest_files[0]).toEqual({ path: 'src/big.ts', lines: 1050 });

    expect(res.hotspots.status).toBe('measured');
    expect(res.hotspots.scoring_basis).toBe('commits_30d_x_complex_functions');
    expect(res.hotspots.top_hotspots[0]).toEqual({
      path: 'src/big.ts',
      commits_30d: 12,
      lines: 1050,
      complex_functions: 5,
      score: 60,
    });

    expect(res.coupling.cycle_count).toBe(1);
    expect(res.coupling.cycles).toEqual([['src/a.ts', 'src/b.ts']]);
    expect(res.coupling.max_fan_out).toBe(2);
    expect(res.coupling.max_fan_in).toBe(1);
  });

  it('fails closed on hotspots when git history is unavailable', () => {
    const res = computeStaticExtendedMetrics({
      files: { 'src/a.ts': 'export const a = 1;\n' },
      churnAvailable: false,
      churnReason: 'shallow-repository',
    });
    expect(res.hotspots).toEqual({
      status: 'unknown',
      reason: 'shallow-repository',
      window_days: 30,
      scoring_basis: null,
      top_hotspots: [],
    });
  });

  it('computes test speed from job timestamps + latest_attempt and fails closed on untimed runs', () => {
    expect(computeTestSpeedAndFlakiness(null)).toMatchObject({
      status: 'unknown',
      reason: 'not-collected',
      timed_runs: 0,
    });
    // Non-empty runs with no timings or null elements must fail closed, never report measured/0.
    expect(computeTestSpeedAndFlakiness([null, { run_id: 1 }])).toMatchObject({
      status: 'unknown',
      reason: 'no-timed-runs',
      timed_runs: 0,
      rerun_count: null,
      rerun_rate: null,
    });

    // Matches the real `collectCi()` inventory run shape (`latest_attempt` + per-job timestamps).
    const fromCiInventory = computeTestSpeedAndFlakiness([
      {
        run_id: 101,
        latest_attempt: 1,
        jobs: [
          { started_at: '2026-12-29T10:00:00Z', completed_at: '2026-12-29T10:01:00Z' },
          { started_at: '2026-12-29T10:00:10Z', completed_at: '2026-12-29T10:02:00Z' },
        ],
      },
      {
        run_id: 102,
        latest_attempt: 2,
        jobs: [
          { started_at: '2026-12-29T11:00:00Z', completed_at: '2026-12-29T11:04:00Z' },
        ],
      },
    ]);
    expect(fromCiInventory).toEqual({
      status: 'measured',
      reason: null,
      sample_runs: 2,
      timed_runs: 2,
      median_duration_ms: 180_000,
      p95_duration_ms: 240_000,
      rerun_count: 1,
      rerun_rate: 0.5,
    });
  });

  it('summarizes review findings and fails closed on missing or invalid entries', () => {
    expect(computeReviewFindingsSummary(null).status).toBe('unknown');
    expect(computeReviewFindingsSummary([])).toMatchObject({ status: 'unknown', reason: 'not-collected' });
    expect(computeReviewFindingsSummary([{ p0: 0, p1: 'bad', p2: 1 }])).toMatchObject({
      status: 'unknown',
      reason: 'invalid-review-entry',
      totals: null,
    });
    expect(computeReviewFindingsSummary([
      { p0: 0, p1: 2, p2: 3 },
      { p0: 1, p1: 0, p2: 1 },
    ])).toEqual({
      status: 'measured',
      reason: null,
      reviewed_prs: 2,
      totals: { p0: 1, p1: 2, p2: 4 },
      blocking_per_pr: 1.5,
    });
  });

  it('finds no cycles in an acyclic DAG', () => {
    const adj = new Map([
      ['a', ['b', 'c']],
      ['b', ['c']],
      ['c', []],
    ]);
    expect(findImportCycles(adj)).toEqual([]);
  });

  it('runs cleanly against the real repository src/ tree with zero false type-only cycles', async () => {
    const report = await collectExtendedQualityMetrics({
      root: ROOT,
      observedAt: '2026-12-29T12:00:00Z',
    });
    expect(report.schema).toBe(EXTENDED_METRICS_SCHEMA);
    expect(report.metrics.file_size.total_files).toBeGreaterThan(50);
    expect(report.metrics.file_size.max_lines).toBeGreaterThan(1000);
    expect(report.metrics.coupling.status).toBe('measured');
    expect(report.metrics.coupling.cycle_count).toBe(0);
    // Type-only route helper imports (e.g. gateway-admin-routes.ts -> gateway.ts) must not create false cycles.
    const cycleMembers = new Set(report.metrics.coupling.cycles.flat());
    expect(cycleMembers.has('src/homeserver/gateway-admin-routes.ts')).toBe(false);
    expect(report.metrics.review_findings.status).toBe('unknown');
  });
});
