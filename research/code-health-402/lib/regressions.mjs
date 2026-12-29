import { canonical, digest, isoSecond, refId, source } from './core.mjs';

export const GATEWAY_RELEASES_SCHEMA = 'gateway-releases-v1';
export const OBSERVATION_WINDOW_DAYS = 14;
export const OBSERVATION_WINDOW_MS = OBSERVATION_WINDOW_DAYS * 24 * 60 * 60 * 1000;
const ISO_SECOND_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const SHA40_RE = /^[a-f0-9]{40}$/;
const SAFE_ID_RE = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,79}$/;
const SEVERITIES = new Set(['critical', 'major', 'minor']);
const REVIEW_STATUSES = new Set(['pending', 'confirmed', 'uncertain']);

function validIso(value) {
  if (typeof value !== 'string' || !ISO_SECOND_RE.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().replace('.000Z', 'Z') === value;
}

function toSafeRef(prefix, id) {
  const normalized = String(id).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  if (!normalized || !SAFE_ID_RE.test(normalized)) {
    throw new TypeError(`invalid identifier for ${prefix}: ${id}`);
  }
  return refId(`${prefix}-${normalized}`);
}

/**
 * Validate `research/code-health-402/gateway-releases.json` strictly (fail-closed).
 * Returns `{ valid: true, releases }` sorted chronologically by `published_at`,
 * or `{ valid: false, errors }`.
 */
export function validateGatewayReleasesRegistry(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, errors: ['registry must be a JSON object'] };
  }
  if (raw.schema !== GATEWAY_RELEASES_SCHEMA) {
    errors.push(`schema must be "${GATEWAY_RELEASES_SCHEMA}"`);
  }
  const policy = raw.policy;
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    errors.push('policy must be an object');
  } else {
    if (!Array.isArray(policy.counted_services) || policy.counted_services.length !== 1 || policy.counted_services[0] !== 'home-gateway.service') {
      errors.push('policy.counted_services must be ["home-gateway.service"]');
    }
    if (policy.observation_window_days !== OBSERVATION_WINDOW_DAYS) {
      errors.push(`policy.observation_window_days must be ${OBSERVATION_WINDOW_DAYS}`);
    }
    if (policy.overlap_attribution !== 'first-introducing-deployment') {
      errors.push('policy.overlap_attribution must be "first-introducing-deployment"');
    }
  }
  if (!Array.isArray(raw.releases)) {
    errors.push('releases must be an array');
    return { valid: false, errors };
  }

  const seenReleaseIds = new Set();
  const releases = [];
  for (let i = 0; i < raw.releases.length; i += 1) {
    const entry = raw.releases[i];
    const p = `releases[${i}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`${p} must be an object`);
      continue;
    }
    if (typeof entry.release_id !== 'string' || !SAFE_ID_RE.test(entry.release_id)) {
      errors.push(`${p}.release_id must match ${SAFE_ID_RE}`);
    } else if (seenReleaseIds.has(entry.release_id)) {
      errors.push(`${p}.release_id duplicate: ${entry.release_id}`);
    } else {
      seenReleaseIds.add(entry.release_id);
    }
    if (typeof entry.commit !== 'string' || !SHA40_RE.test(entry.commit)) {
      errors.push(`${p}.commit must be a 40-char lowercase hex SHA`);
    }
    if (!validIso(entry.published_at)) {
      errors.push(`${p}.published_at must be a UTC ISO-8601 second timestamp`);
    }
    const review = entry.review;
    if (!review || typeof review !== 'object' || Array.isArray(review)) {
      errors.push(`${p}.review must be an object`);
      continue;
    }
    if (!REVIEW_STATUSES.has(review.status)) {
      errors.push(`${p}.review.status must be pending, confirmed, or uncertain`);
      continue;
    }
    if (review.status === 'confirmed') {
      if (review.confirmed_by_role !== 'owning-maintainer') {
        errors.push(`${p}.review.confirmed_by_role must be "owning-maintainer"`);
      }
      if (typeof review.confirmation_id !== 'string' || !SAFE_ID_RE.test(review.confirmation_id)) {
        errors.push(`${p}.review.confirmation_id must match ${SAFE_ID_RE}`);
      }
      if (!validIso(review.confirmed_at)) {
        errors.push(`${p}.review.confirmed_at must be a UTC ISO-8601 second timestamp`);
      } else if (validIso(entry.published_at) && Date.parse(review.confirmed_at) < Date.parse(entry.published_at) + OBSERVATION_WINDOW_MS) {
        errors.push(`${p}.review.confirmed_at cannot precede the end of the 14-day observation window`);
      }
      if (!Array.isArray(review.regressions)) {
        errors.push(`${p}.review.regressions must be an array`);
      } else {
        for (let j = 0; j < review.regressions.length; j += 1) {
          const r = review.regressions[j];
          const rp = `${p}.review.regressions[${j}]`;
          if (!r || typeof r !== 'object' || Array.isArray(r)) {
            errors.push(`${rp} must be an object`);
            continue;
          }
          if (typeof r.issue_id !== 'string' || !SAFE_ID_RE.test(r.issue_id)) {
            errors.push(`${rp}.issue_id must match ${SAFE_ID_RE}`);
          }
          if (typeof r.introduction_commit !== 'string' || !SHA40_RE.test(r.introduction_commit)) {
            errors.push(`${rp}.introduction_commit must be a 40-char lowercase hex SHA`);
          }
          if (typeof r.known_good_release_id !== 'string' || !SAFE_ID_RE.test(r.known_good_release_id)) {
            errors.push(`${rp}.known_good_release_id must match ${SAFE_ID_RE}`);
          } else if (r.known_good_release_id === entry.release_id) {
            errors.push(`${rp}.known_good_release_id must differ from release_id`);
          }
          if (!SEVERITIES.has(r.severity)) {
            errors.push(`${rp}.severity must be critical, major, or minor`);
          }
          if (!validIso(r.first_observed_at)) {
            errors.push(`${rp}.first_observed_at must be a UTC ISO-8601 second timestamp`);
          } else if (validIso(entry.published_at)) {
            const obs = Date.parse(r.first_observed_at);
            const pub = Date.parse(entry.published_at);
            if (obs < pub || obs >= pub + OBSERVATION_WINDOW_MS) {
              errors.push(`${rp}.first_observed_at must fall within [${entry.published_at}, window_end)`);
            }
          }
        }
      }
    }
    releases.push(entry);
  }

  if (errors.length > 0) return { valid: false, errors };
  releases.sort((a, b) => Date.parse(a.published_at) - Date.parse(b.published_at));
  return { valid: true, releases };
}

/**
 * Overlap attribution rule (INFER-718 owner decision):
 * Given chronologically ordered gateway deployments and an `isAncestor(introCommit, releaseCommit)`
 * predicate, returns the FIRST deployment that contained `introCommit` and the immediately
 * preceding deployment as `known_good_release_id` (or null if none precedes it).
 */
export function attributeCommitToFirstRelease(releases, introCommit, isAncestor) {
  const sorted = [...releases].sort((a, b) => Date.parse(a.published_at) - Date.parse(b.published_at));
  for (let i = 0; i < sorted.length; i += 1) {
    if (isAncestor(introCommit, sorted[i].commit)) {
      return {
        release_id: sorted[i].release_id,
        known_good_release_id: i > 0 ? sorted[i - 1].release_id : null,
      };
    }
  }
  return null;
}

/**
 * Evaluate the `confirmed_regressions` v1 metric slot from the tracked gateway release registry.
 *
 * Fail-closed rules:
 * - Invalid registry → `status: "unknown", reason: "incomplete-input"`.
 * - No closed 14-day release windows yet → `status: "unknown", reason: "not-collected"`.
 * - Any closed 14-day release window with `review.status !== "confirmed"` (pending or uncertain) →
 *   `status: "unknown", reason: "incomplete-input"` (never fabricates zero or cherry-picks).
 * - Duplicate `issue_id` across the cohort → `status: "unknown", reason: "incomplete-input"`.
 * - Otherwise emits `status: "measured"` with an exact v1 contract payload and `extraEvidenceRefs`.
 */
export function evaluateConfirmedRegressions(
  rawRegistry,
  {
    observedAt,
    runRef = refId('local-release-survey'),
    attempt = 1,
    platform = 'linux-x64',
    registryPath = 'research/code-health-402/gateway-releases.json',
    surveyEvidencePath = 'evidence/release-regression-survey.json',
  },
) {
  const nowMs = Date.parse(observedAt);
  const validation = validateGatewayReleasesRegistry(rawRegistry);
  if (!validation.valid) {
    return {
      metric: {
        slot_ref: refId('slot-confirmed-regressions'),
        observed_at: observedAt,
        source: null,
        population: null,
        unit: 'regressions',
        status: 'unknown',
        payload: null,
        reason: 'incomplete-input',
      },
      surveyEvidence: {
        status: 'unknown',
        reason: 'Gateway release registry failed validation.',
        errors: validation.errors,
        release_inventory_complete: false,
        issue_survey_complete: false,
        registry_path: registryPath,
        record_contract: 'research/code-health-402/release-regression-record.md',
        observed_at: observedAt,
      },
      extraEvidenceRefs: {},
    };
  }

  const closedReleases = [];
  const openReleases = [];
  for (const rel of validation.releases) {
    const pubMs = Date.parse(rel.published_at);
    const windowEndMs = pubMs + OBSERVATION_WINDOW_MS;
    const item = { ...rel, window_end: isoSecond(new Date(windowEndMs)) };
    if (windowEndMs <= nowMs) closedReleases.push(item);
    else openReleases.push(item);
  }

  if (closedReleases.length === 0) {
    return {
      metric: {
        slot_ref: refId('slot-confirmed-regressions'),
        observed_at: observedAt,
        source: null,
        population: null,
        unit: 'regressions',
        status: 'unknown',
        payload: null,
        reason: 'not-collected',
      },
      surveyEvidence: {
        status: 'unknown',
        reason: 'No 14-day gateway deployment observation window has closed yet.',
        release_inventory_complete: true,
        issue_survey_complete: false,
        closed_releases: 0,
        open_releases: openReleases.map(r => ({ release_id: r.release_id, published_at: r.published_at, window_end: r.window_end })),
        registry_path: registryPath,
        record_contract: 'research/code-health-402/release-regression-record.md',
        observed_at: observedAt,
      },
      extraEvidenceRefs: {},
    };
  }

  const unreviewed = closedReleases.filter(r => r.review.status !== 'confirmed');
  if (unreviewed.length > 0) {
    return {
      metric: {
        slot_ref: refId('slot-confirmed-regressions'),
        observed_at: observedAt,
        source: null,
        population: null,
        unit: 'regressions',
        status: 'unknown',
        payload: null,
        reason: 'incomplete-input',
      },
      surveyEvidence: {
        status: 'unknown',
        reason: 'One or more closed 14-day gateway deployment windows await owning-maintainer confirmation.',
        release_inventory_complete: true,
        issue_survey_complete: false,
        unreviewed_closed_releases: unreviewed.map(r => ({
          release_id: r.release_id,
          window_end: r.window_end,
          review_status: r.review.status,
        })),
        registry_path: registryPath,
        record_contract: 'research/code-health-402/release-regression-record.md',
        observed_at: observedAt,
      },
      extraEvidenceRefs: {},
    };
  }

  // Every closed release window is confirmed by the owning maintainer.
  const cohortStart = closedReleases[0].published_at;
  const lastClosedPubMs = Date.parse(closedReleases[closedReleases.length - 1].published_at);
  // Half-open [cohort_start, cohort_end): cohort_end is 1 second after the last closed release's
  // published_at (guaranteed <= observedAt because window_end = pub + 14d <= observedAt).
  const cohortEnd = isoSecond(new Date(lastClosedPubMs + 1_000));

  const extraEvidenceRefs = {};
  const releaseWindows = [];
  const regressions = [];
  const seenIssueRefs = new Set();

  for (const rel of closedReleases) {
    const relRef = toSafeRef('release', rel.release_id);
    extraEvidenceRefs[relRef] = { kind: 'artifact-file', path: surveyEvidencePath };
    releaseWindows.push({
      release_ref: relRef,
      published: true,
      published_at: rel.published_at,
      window_end: rel.window_end,
      observed_window: 'complete',
    });

    const confirmRef = toSafeRef('confirm', rel.review.confirmation_id);
    extraEvidenceRefs[confirmRef] = { kind: 'artifact-file', path: surveyEvidencePath };

    for (const reg of rel.review.regressions) {
      const issueRef = toSafeRef('issue', reg.issue_id);
      if (seenIssueRefs.has(issueRef)) {
        return {
          metric: {
            slot_ref: refId('slot-confirmed-regressions'),
            observed_at: observedAt,
            source: null,
            population: null,
            unit: 'regressions',
            status: 'unknown',
            payload: null,
            reason: 'incomplete-input',
          },
          surveyEvidence: {
            status: 'unknown',
            reason: `Duplicate confirmed regression issue_id in cohort: ${reg.issue_id}`,
            release_inventory_complete: true,
            issue_survey_complete: false,
            registry_path: registryPath,
            record_contract: 'research/code-health-402/release-regression-record.md',
            observed_at: observedAt,
          },
          extraEvidenceRefs: {},
        };
      }
      seenIssueRefs.add(issueRef);
      const knownGoodRef = toSafeRef('release', reg.known_good_release_id);
      const evidenceRef = toSafeRef('reg-evidence', `${rel.release_id}-${reg.issue_id}`);
      extraEvidenceRefs[issueRef] = { kind: 'artifact-file', path: surveyEvidencePath };
      extraEvidenceRefs[knownGoodRef] = { kind: 'artifact-file', path: surveyEvidencePath };
      extraEvidenceRefs[evidenceRef] = { kind: 'artifact-file', path: surveyEvidencePath };

      regressions.push({
        release_ref: relRef,
        introduction_commit: reg.introduction_commit,
        known_good_release_ref: knownGoodRef,
        issue_ref: issueRef,
        supporting_evidence_ref: evidenceRef,
        confirmation_ref: confirmRef,
        confirmation_role: 'owning-maintainer',
        severity: reg.severity,
        first_observed_at: reg.first_observed_at,
      });
    }
  }

  const registryRef = refId('gateway-releases-registry');
  const surveyRef = refId('release-regression-survey');
  const recordContractRef = refId('release-regression-record-contract');
  extraEvidenceRefs[registryRef] = { kind: 'source', path: registryPath, line: 1 };

  const metric = {
    slot_ref: refId('slot-confirmed-regressions'),
    observed_at: observedAt,
    source: source({
      runRef,
      attempt,
      toolName: 'gateway-releases-survey',
      toolVersion: '1.0.0',
      language: 'typescript',
      platform,
      metricVersion: '1.0',
      scopeVersion: 'reviewed-release-survey-v1',
      configDigest: digest(canonical(rawRegistry.policy)),
      scopeDigest: digest(canonical({ registryPath, releases: closedReleases.map(r => r.release_id) })),
    }),
    population: {
      included_refs: [registryRef, surveyRef, recordContractRef],
      excluded_refs: [],
    },
    unit: 'regressions',
    status: 'measured',
    payload: {
      as_of: observedAt,
      cohort_start: cohortStart,
      cohort_end: cohortEnd,
      cohort_policy: 'published-in-cohort',
      window_closed: true,
      survey_complete: true,
      eligible_releases: releaseWindows.length,
      releases: releaseWindows,
      regressions,
    },
    reason: null,
  };

  return {
    metric,
    surveyEvidence: {
      status: 'measured',
      policy: rawRegistry.policy,
      cohort_start: cohortStart,
      cohort_end: cohortEnd,
      eligible_releases: releaseWindows.length,
      regression_count: regressions.length,
      closed_releases: closedReleases.map(r => ({
        release_id: r.release_id,
        commit: r.commit,
        published_at: r.published_at,
        window_end: r.window_end,
        confirmation_id: r.review.confirmation_id,
        confirmed_at: r.review.confirmed_at,
        regressions: r.review.regressions,
      })),
      open_releases: openReleases.map(r => ({ release_id: r.release_id, published_at: r.published_at, window_end: r.window_end })),
      registry_path: registryPath,
      record_contract: 'research/code-health-402/release-regression-record.md',
      observed_at: observedAt,
    },
    extraEvidenceRefs,
  };
}
