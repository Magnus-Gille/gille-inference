import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
// The prewarm needs Python 3.11.4+ with lzma (stock macOS python3 is older); same lookup as the script.
const python = ['python3.14', 'python3.13', 'python3.12', 'python3.11', '/opt/homebrew/bin/python3', 'python3']
  .find(candidate => spawnSync(candidate, ['-I', '-c',
    'import sys, lzma, tomllib, tarfile; sys.exit(not hasattr(tarfile, "data_filter"))']).status === 0) ?? 'python3';
const script = join(repoRoot, 'scripts/m5-build-prewarm.sh');
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: gitEnv });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
};

describe('M5 build-cache prewarm (INFER-572)', () => {
  it('passes the offline Python regression suite', () => {
    const result = spawnSync(python, ['tests/test_m5_build_prewarm.py'], { cwd: repoRoot, encoding: 'utf8' });
    expect(result.stdout + result.stderr).not.toContain('FAILED');
    expect(result.status, result.stdout + result.stderr).toBe(0);
  }, 120_000);

  it('refuses malformed operator arguments before touching Git or SSH', () => {
    const sha = 'a'.repeat(40);
    for (const args of [
      ['apply', 'main', '/x', sha, '--npm-dir', '.'],
      ['apply', sha, '/x', 'HEAD', '--npm-dir', '.'],
      ['dry-run', sha, '/x', sha],
      ['dry-run', sha, '/x', sha, '--npm-dir', '$(id)'],
      ['dry-run', sha, '/x', sha, '--shell', 'x'],
    ]) {
      const result = spawnSync('bash', [script, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH } });
      expect(result.status, args.join(' ')).toBe(2);
    }
  });

  it('dry-run computes the client repository id and checks lockfiles without SSH', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'prewarm-'));
    try {
      const tool = join(scratch, 'tool');
      git(scratch, 'clone', '--quiet', repoRoot, tool);
      const release = git(tool, 'rev-parse', 'HEAD');
      const project = join(scratch, 'project');
      mkdirSync(join(project, 'src-tauri'), { recursive: true });
      writeFileSync(join(project, 'rust-toolchain.toml'), '[toolchain]\nchannel = "1.99.0"\n');
      writeFileSync(join(project, 'src-tauri/Cargo.toml'), '[workspace]\n');
      writeFileSync(join(project, 'src-tauri/Cargo.lock'), 'version = 4\n\n[[package]]\nname = "serde_json"\n'
        + 'version = "1.0.157"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n'
        + `checksum = "${'a'.repeat(64)}"\n`);
      writeFileSync(join(project, 'package.json'), '{"name":"p"}');
      writeFileSync(join(project, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {
        '': {}, 'node_modules/yocto-queue': { resolved: 'https://registry.npmjs.org/yocto-queue/-/yocto-queue-0.1.0.tgz',
          integrity: `sha512-${Buffer.alloc(64).toString('base64')}` } } }));
      git(project, 'init', '--quiet');
      git(project, 'add', '.');
      git(project, 'commit', '--quiet', '-m', 'p');
      const projectSha = git(project, 'rev-parse', 'HEAD');
      const env = { PATH: process.env.PATH, HOME: scratch, M5_BUILD_DEPLOY_HOST: 'unreachable.invalid' };
      const ok = spawnSync('bash', ['scripts/m5-build-prewarm.sh', 'dry-run', release, project, projectSha,
        '--cargo-manifest', 'src-tauri/Cargo.toml', '--npm-dir', '.'], { cwd: tool, encoding: 'utf8', env });
      expect(ok.status, ok.stdout + ok.stderr).toBe(0);
      expect(ok.stdout).toContain('"event": "checked"');
      expect(ok.stdout).toMatch(/Plan: dry-run prewarm of repository cache [0-9a-f]{64} /);

      writeFileSync(join(project, 'data.txt'), 'not needed by the prewarm');
      writeFileSync(join(project, 'src-tauri/.env.local'), 'TOKEN=x');
      git(project, 'add', '-f', 'data.txt', 'src-tauri/.env.local');
      git(project, 'commit', '--quiet', '-m', 'secret');
      const leaked = spawnSync('bash', ['scripts/m5-build-prewarm.sh', 'dry-run', release, project,
        git(project, 'rev-parse', 'HEAD'), '--cargo-manifest', 'src-tauri/Cargo.toml', '--npm-dir', '.'],
        { cwd: tool, encoding: 'utf8', env });
      expect(leaked.status).toBe(1);
      expect(leaked.stderr).toContain('forbidden path');
      expect(leaked.stderr).toContain('nothing was sent');
      git(project, 'rm', '--quiet', 'src-tauri/.env.local');

      // Protected paths anywhere in a sent Cargo subtree are refused from the tree listing too.
      mkdirSync(join(project, 'src-tauri/data'));
      writeFileSync(join(project, 'src-tauri/data/owner.db'), 'private');
      git(project, 'add', '-f', 'src-tauri/data/owner.db');
      git(project, 'commit', '--quiet', '-m', 'data');
      const data = spawnSync('bash', ['scripts/m5-build-prewarm.sh', 'dry-run', release, project,
        git(project, 'rev-parse', 'HEAD'), '--cargo-manifest', 'src-tauri/Cargo.toml'],
        { cwd: tool, encoding: 'utf8', env });
      expect(data.status).toBe(1);
      expect(data.stderr).toContain('refusing src-tauri/data/owner.db');
      git(project, 'rm', '--quiet', 'src-tauri/data/owner.db');

      // A project .npmrc is refused from tree metadata; its content (often a token) is never read.
      writeFileSync(join(project, '.npmrc'), '//registry.npmjs.org/:_authToken=secret\n');
      git(project, 'add', '-f', '.npmrc');
      git(project, 'commit', '--quiet', '-m', 'npmrc');
      const npmrc = spawnSync('bash', ['scripts/m5-build-prewarm.sh', 'dry-run', release, project,
        git(project, 'rev-parse', 'HEAD'), '--cargo-manifest', 'src-tauri/Cargo.toml', '--npm-dir', '.'],
        { cwd: tool, encoding: 'utf8', env });
      expect(npmrc.status).toBe(1);
      expect(npmrc.stderr).toContain('refusing .npmrc');
      expect(npmrc.stdout + npmrc.stderr).not.toContain('secret');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 60_000);
});
