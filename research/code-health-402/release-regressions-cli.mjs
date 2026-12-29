#!/usr/bin/env node
/**
 * Operator helper for INFER-718 (`confirmed_regressions` from gateway deployments).
 *
 * Usage:
 *   node research/code-health-402/release-regressions-cli.mjs record --commit <40-hex> --published-at <ISO-Z> [--release-id <id>]
 *   node research/code-health-402/release-regressions-cli.mjs candidates --release <release_id>
 *   node research/code-health-402/release-regressions-cli.mjs confirm --release <release_id> --decision none|yes|uncertain --confirmation-id <id> [--regressions-json <path>]
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OBSERVATION_WINDOW_MS,
  attributeCommitToFirstRelease,
  validateGatewayReleasesRegistry,
} from './lib/regressions.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const DEFAULT_REGISTRY = path.join(HERE, 'gateway-releases.json');

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument: ${a}`);
    const key = a.slice(2);
    const val = argv[i + 1];
    if (val === undefined || val.startsWith('--')) throw new Error(`missing value for --${key}`);
    flags[key] = val;
    i += 1;
  }
  return flags;
}

function loadRegistry(file) {
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const check = validateGatewayReleasesRegistry(raw);
  if (!check.valid) throw new Error(`invalid registry: ${check.errors.join('; ')}`);
  return raw;
}

function saveRegistry(file, raw) {
  const check = validateGatewayReleasesRegistry(raw);
  if (!check.valid) throw new Error(`refusing to write invalid registry: ${check.errors.join('; ')}`);
  writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
}

function gitIsAncestor(ancestor, descendant) {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { cwd: ROOT, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function cmdRecord(flags, file) {
  const commit = flags.commit;
  const publishedAt = flags['published-at'];
  if (!commit || !publishedAt) throw new Error('record requires --commit and --published-at');
  const day = publishedAt.slice(0, 10).replaceAll('-', '');
  const releaseId = flags['release-id'] ?? `gw-${day}-${commit.slice(0, 8)}`;
  const raw = loadRegistry(file);
  const existing = raw.releases.find(r => r.release_id === releaseId);
  if (existing) {
    if (existing.commit === commit && existing.published_at === publishedAt) {
      console.log(`release ${releaseId} already recorded (no-op)`);
      return;
    }
    throw new Error(`release_id conflict for ${releaseId}: stored (${existing.commit}, ${existing.published_at}) differs from (${commit}, ${publishedAt})`);
  }
  raw.releases.push({
    release_id: releaseId,
    commit,
    published_at: publishedAt,
    review: { status: 'pending' },
  });
  raw.releases.sort((a, b) => Date.parse(a.published_at) - Date.parse(b.published_at));
  saveRegistry(file, raw);
  console.log(`recorded ${releaseId} (${commit}) at ${publishedAt}`);
}

function cmdCandidates(flags, file) {
  const releaseId = flags.release;
  if (!releaseId) throw new Error('candidates requires --release <release_id>');
  const raw = loadRegistry(file);
  const rel = raw.releases.find(r => r.release_id === releaseId);
  if (!rel) throw new Error(`unknown release: ${releaseId}`);
  const pubMs = Date.parse(rel.published_at);
  const endIso = new Date(pubMs + OBSERVATION_WINDOW_MS).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const closed = Date.now() >= pubMs + OBSERVATION_WINDOW_MS;

  const sorted = [...raw.releases].sort((a, b) => Date.parse(a.published_at) - Date.parse(b.published_at));
  const relIdx = sorted.findIndex(r => r.release_id === releaseId);
  const prevReleaseId = relIdx > 0 ? sorted[relIdx - 1].release_id : null;

  // Collect candidate reverts and fix commits merged during [published_at, window_end).
  const logOut = execFileSync(
    'git',
    ['log', `--since=${rel.published_at}`, `--until=${endIso}`, '--grep=^fix\\|^Revert\\|rollback', '--format=%H%x1f%cI%x1f%s%x1f%b%x1e'],
    { cwd: ROOT, encoding: 'utf8' },
  ).trim();
  const candidates = logOut
    ? logOut.split('\x1e').map(r => r.trim()).filter(Boolean).map((record) => {
        const [sha, date, subject, body = ''] = record.split('\x1f');
        const revertMatch = /This reverts commit ([a-f0-9]{40})/i.exec(body);
        const introCommit = revertMatch ? revertMatch[1].toLowerCase() : null;
        const attribution = introCommit ? attributeCommitToFirstRelease(sorted, introCommit, gitIsAncestor) : null;
        return {
          sha,
          date,
          subject,
          suggested_introduction_commit: introCommit,
          suggested_release: attribution?.release_id ?? null,
          known_good_release: attribution?.known_good_release_id ?? prevReleaseId,
        };
      })
    : [];

  console.log(JSON.stringify({
    release_id: rel.release_id,
    commit: rel.commit,
    published_at: rel.published_at,
    window_end: endIso,
    window_closed: closed,
    review_status: rel.review.status,
    candidate_count: candidates.length,
    candidates,
    owner_prompt: `Kom dessa ${candidates.length} kandidatfel med driftsättning ${rel.release_id} (${rel.commit.slice(0, 8)})? Svara: ja / inget av dem / osäker.`,
  }, null, 2));
}

function cmdConfirm(flags, file) {
  const releaseId = flags.release;
  const decision = flags.decision;
  const confirmationId = flags['confirmation-id'];
  if (!releaseId || !decision) throw new Error('confirm requires --release and --decision (none|yes|uncertain)');
  const raw = loadRegistry(file);
  const rel = raw.releases.find(r => r.release_id === releaseId);
  if (!rel) throw new Error(`unknown release: ${releaseId}`);

  if (decision === 'uncertain') {
    rel.review = { status: 'uncertain' };
  } else if (decision === 'none' || decision === 'yes') {
    if (!confirmationId) throw new Error(`--confirmation-id is required for decision=${decision}`);
    const nowMs = Date.now();
    const windowEndMs = Date.parse(rel.published_at) + OBSERVATION_WINDOW_MS;
    if (nowMs < windowEndMs) {
      throw new Error(`cannot confirm ${releaseId} before its 14-day observation window closes at ${new Date(windowEndMs).toISOString().replace(/\.\d{3}Z$/, 'Z')}`);
    }
    let regressions = [];
    if (decision === 'yes') {
      if (!flags['regressions-json']) {
        throw new Error('--regressions-json is required for decision=yes');
      }
      regressions = JSON.parse(readFileSync(flags['regressions-json'], 'utf8'));
      if (!Array.isArray(regressions) || regressions.length === 0) {
        throw new Error('decision=yes requires a non-empty regressions array (use --decision none for zero regressions)');
      }
    }
    rel.review = {
      status: 'confirmed',
      confirmed_by_role: 'owning-maintainer',
      confirmation_id: confirmationId,
      confirmed_at: new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      regressions,
    };
  } else {
    throw new Error(`invalid --decision: ${decision}`);
  }
  saveRegistry(file, raw);
  console.log(`updated review for ${releaseId}: ${rel.review.status}`);
}

const [cmd, ...rest] = process.argv.slice(2);
const flags = parseFlags(rest);
const registryFile = flags.registry ? path.resolve(flags.registry) : DEFAULT_REGISTRY;

if (cmd === 'record') cmdRecord(flags, registryFile);
else if (cmd === 'candidates') cmdCandidates(flags, registryFile);
else if (cmd === 'confirm') cmdConfirm(flags, registryFile);
else {
  console.error('usage: release-regressions-cli.mjs <record|candidates|confirm> [options]');
  process.exit(2);
}
