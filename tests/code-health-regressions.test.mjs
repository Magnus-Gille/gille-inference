import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateObjective } from '../contracts/grimnir-code-health-v1/scripts/lib/code-health-objective.mjs';
import {
  attributeCommitToFirstRelease,
  evaluateConfirmedRegressions,
  validateGatewayReleasesRegistry,
} from '../research/code-health-402/lib/regressions.mjs';
import { refId } from '../research/code-health-402/lib/core.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

async function loadSchema() {
  return JSON.parse(
    await readFile(path.join(ROOT, 'contracts/grimnir-code-health-v1/docs/code-health-objective-v1.schema.json'), 'utf8'),
  );
}

function wrapObjective(observedAt, regressionsMetric) {
  const unknownSlot = (name, unit) => ({
    slot_ref: refId(`slot-${name.replaceAll('_', '-')}`),
    observed_at: observedAt,
    source: null,
    population: null,
    unit,
    status: 'unknown',
    payload: null,
    reason: 'not-collected',
  });
  return {
    contract_version: '1.0',
    snapshot_id: refId('snap-test-718'),
    supersedes_ref: null,
    correction_ref: null,
    repository: { owner: 'Magnus-Gille', name: 'gille-inference' },
    commit: '4bc1c5e479505b8c581657c60d01d1d966ebac5f',
    observed_at: observedAt,
    metrics: {
      complex_functions: unknownSlot('complex_functions', 'functions'),
      unused_candidates: unknownSlot('unused_candidates', 'candidates'),
      coverage: unknownSlot('coverage', 'lines'),
      ci_first_attempt: unknownSlot('ci_first_attempt', 'runs'),
      confirmed_regressions: regressionsMetric,
    },
  };
}

const BASE_POLICY = {
  counted_services: ['home-gateway.service'],
  observation_window_days: 14,
  overlap_attribution: 'first-introducing-deployment',
};

describe('INFER-718 confirmed_regressions producer', () => {
  it('validates the tracked gateway-releases.json and keeps the open window unknown (not zero)', async () => {
    const raw = JSON.parse(
      await readFile(path.join(ROOT, 'research/code-health-402/gateway-releases.json'), 'utf8'),
    );
    expect(validateGatewayReleasesRegistry(raw).valid).toBe(true);
    const evaluated = evaluateConfirmedRegressions(raw, { observedAt: '2026-12-29T12:00:00Z' });
    expect(evaluated.metric.status).toBe('unknown');
    expect(evaluated.metric.reason).toBe('not-collected');

    const schema = await loadSchema();
    const checked = validateObjective(schema, wrapObjective('2026-12-29T12:00:00Z', evaluated.metric));
    expect(checked.valid).toBe(true);
  });

  it('keeps closed but unreviewed or uncertain windows unknown (never fabricates zero)', async () => {
    const registry = {
      schema: 'gateway-releases-v1',
      policy: BASE_POLICY,
      releases: [
        {
          release_id: 'gw-20261201-aaaaaaaa',
          commit: 'a'.repeat(40),
          published_at: '2026-12-01T10:00:00Z',
          review: { status: 'uncertain' },
        },
      ],
    };
    const evaluated = evaluateConfirmedRegressions(registry, { observedAt: '2026-12-29T12:00:00Z' });
    expect(evaluated.metric.status).toBe('unknown');
    expect(evaluated.metric.reason).toBe('incomplete-input');
  });

  it('emits a contract-valid measured payload for closed confirmed zero-regression windows', async () => {
    const registry = {
      schema: 'gateway-releases-v1',
      policy: BASE_POLICY,
      releases: [
        {
          release_id: 'gw-20261201-aaaaaaaa',
          commit: 'a'.repeat(40),
          published_at: '2026-12-01T10:00:00Z',
          review: {
            status: 'confirmed',
            confirmed_by_role: 'owning-maintainer',
            confirmation_id: 'owner-20261216',
            confirmed_at: '2026-12-16T09:00:00Z',
            regressions: [],
          },
        },
        {
          // Still open at observedAt: excluded from closed cohort cleanly.
          release_id: 'gw-20261228-bbbbbbbb',
          commit: 'b'.repeat(40),
          published_at: '2026-12-28T12:00:00Z',
          review: { status: 'pending' },
        },
      ],
    };
    const observedAt = '2026-12-29T12:00:00Z';
    const evaluated = evaluateConfirmedRegressions(registry, { observedAt });
    expect(evaluated.metric.status).toBe('measured');
    expect(evaluated.metric.payload.eligible_releases).toBe(1);
    expect(evaluated.metric.payload.regressions).toEqual([]);

    const schema = await loadSchema();
    const checked = validateObjective(schema, wrapObjective(observedAt, evaluated.metric));
    expect(checked.schemaErrors).toEqual([]);
    expect(checked.semanticErrors).toEqual([]);
    expect(checked.valid).toBe(true);
    expect(checked.aggregate.metrics.confirmed_regressions.regression_count).toBe(0);
    expect(checked.aggregate.metrics.confirmed_regressions.sparse).toBe(true);
  });

  it('emits contract-valid measured regressions with deduplication and evidence refs', async () => {
    const registry = {
      schema: 'gateway-releases-v1',
      policy: BASE_POLICY,
      releases: [
        {
          release_id: 'gw-20261201-aaaaaaaa',
          commit: 'a'.repeat(40),
          published_at: '2026-12-01T10:00:00Z',
          review: {
            status: 'confirmed',
            confirmed_by_role: 'owning-maintainer',
            confirmation_id: 'owner-20261216',
            confirmed_at: '2026-12-16T09:00:00Z',
            regressions: [],
          },
        },
        {
          release_id: 'gw-20261205-bbbbbbbb',
          commit: 'b'.repeat(40),
          published_at: '2026-12-05T10:00:00Z',
          review: {
            status: 'confirmed',
            confirmed_by_role: 'owning-maintainer',
            confirmation_id: 'owner-20261220',
            confirmed_at: '2026-12-20T09:00:00Z',
            regressions: [
              {
                issue_id: 'infer-646',
                introduction_commit: 'c'.repeat(40),
                known_good_release_id: 'gw-20261201-aaaaaaaa',
                severity: 'major',
                first_observed_at: '2026-12-07T11:30:00Z',
                evidence_note: 'Startup OOM fixed in INFER-646.',
              },
            ],
          },
        },
      ],
    };
    const observedAt = '2026-12-29T12:00:00Z';
    const evaluated = evaluateConfirmedRegressions(registry, { observedAt });
    expect(evaluated.metric.status).toBe('measured');
    expect(evaluated.metric.payload.eligible_releases).toBe(2);
    expect(evaluated.metric.payload.regressions).toHaveLength(1);

    const schema = await loadSchema();
    const checked = validateObjective(schema, wrapObjective(observedAt, evaluated.metric));
    expect(checked.schemaErrors).toEqual([]);
    expect(checked.semanticErrors).toEqual([]);
    expect(checked.valid).toBe(true);
    expect(checked.aggregate.metrics.confirmed_regressions.severity_counts).toEqual({
      critical: 0,
      major: 1,
      minor: 0,
    });
  });

  it('attributes an introducing commit to the FIRST deployment containing it under overlapping windows', () => {
    const releases = [
      { release_id: 'gw-1', commit: '1'.repeat(40), published_at: '2026-12-01T00:00:00Z' },
      { release_id: 'gw-2', commit: '2'.repeat(40), published_at: '2026-12-05T00:00:00Z' },
      { release_id: 'gw-3', commit: '3'.repeat(40), published_at: '2026-12-09T00:00:00Z' },
    ];
    // Intro commit landed before gw-2, so both gw-2 and gw-3 contain it.
    const isAncestor = (_intro, relCommit) => relCommit !== '1'.repeat(40);
    expect(attributeCommitToFirstRelease(releases, 'f'.repeat(40), isAncestor)).toEqual({
      release_id: 'gw-2',
      known_good_release_id: 'gw-1',
    });
  });

  it('fails closed on premature confirmation, rolled-over calendar dates, hyphen collisions, and duplicate issues', () => {
    const premature = {
      schema: 'gateway-releases-v1',
      policy: BASE_POLICY,
      releases: [{
        release_id: 'gw-20261201-aaaaaaaa',
        commit: 'a'.repeat(40),
        published_at: '2026-12-01T10:00:00Z',
        review: {
          status: 'confirmed',
          confirmed_by_role: 'owning-maintainer',
          confirmation_id: 'early-1',
          confirmed_at: '2026-12-05T10:00:00Z',
          regressions: [],
        },
      }],
    };
    expect(validateGatewayReleasesRegistry(premature).valid).toBe(false);
    expect(evaluateConfirmedRegressions(premature, { observedAt: '2026-12-29T12:00:00Z' }).metric.status).toBe('unknown');

    const badDate = {
      schema: 'gateway-releases-v1',
      policy: BASE_POLICY,
      releases: [{
        release_id: 'gw-20260230-aaaaaaaa',
        commit: 'a'.repeat(40),
        published_at: '2026-02-30T10:00:00Z',
        review: { status: 'pending' },
      }],
    };
    expect(validateGatewayReleasesRegistry(badDate).valid).toBe(false);

    const trailingHyphen = {
      schema: 'gateway-releases-v1',
      policy: BASE_POLICY,
      releases: [{
        release_id: 'gw-1-',
        commit: 'a'.repeat(40),
        published_at: '2026-12-01T10:00:00Z',
        review: { status: 'pending' },
      }],
    };
    expect(validateGatewayReleasesRegistry(trailingHyphen).valid).toBe(false);

    const duplicateIssue = {
      schema: 'gateway-releases-v1',
      policy: BASE_POLICY,
      releases: [
        {
          release_id: 'gw-1',
          commit: 'a'.repeat(40),
          published_at: '2026-12-01T10:00:00Z',
          review: {
            status: 'confirmed',
            confirmed_by_role: 'owning-maintainer',
            confirmation_id: 'c-1',
            confirmed_at: '2026-12-16T10:00:00Z',
            regressions: [{
              issue_id: 'infer-999',
              introduction_commit: 'c'.repeat(40),
              known_good_release_id: 'gw-0',
              severity: 'minor',
              first_observed_at: '2026-12-02T10:00:00Z',
            }],
          },
        },
        {
          release_id: 'gw-2',
          commit: 'b'.repeat(40),
          published_at: '2026-12-05T10:00:00Z',
          review: {
            status: 'confirmed',
            confirmed_by_role: 'owning-maintainer',
            confirmation_id: 'c-2',
            confirmed_at: '2026-12-20T10:00:00Z',
            regressions: [{
              issue_id: 'infer-999',
              introduction_commit: 'd'.repeat(40),
              known_good_release_id: 'gw-1',
              severity: 'minor',
              first_observed_at: '2026-12-06T10:00:00Z',
            }],
          },
        },
      ],
    };
    const dupEval = evaluateConfirmedRegressions(duplicateIssue, { observedAt: '2026-12-29T12:00:00Z' });
    expect(dupEval.metric.status).toBe('unknown');
    expect(dupEval.metric.reason).toBe('incomplete-input');
  });
});
