# M5 build cache prewarm

Builds on the M5 builder have no network (see [M5 remote build/test](./m5-remote-build.md)). A
project whose lockfile moves ahead of its repository cache fails offline, for example with
`serde_json 1.0.157` missing or npm `ENOTCACHED`. This page is the owner-run step that fills one
project's cache for one exact revision. It changes nothing in the worker, the SSH forced command,
the image or the build containers. Builds keep `--network=none`, and the prewarm itself runs no
package scripts.
Tracked in INFER-572.

## Use

Run on the operator machine, in a clean gille-inference checkout at the accepted release. It needs
the project checkout and the project's full revision SHA, and Python 3.11.4 or newer with `lzma`
(on macOS, Homebrew `python3`; the script finds it):

```sh
scripts/m5-build-prewarm.sh dry-run <accepted-full-sha> <project-checkout> <project-full-sha> \
  --cargo-manifest src-tauri/Cargo.toml --npm-dir . --ort-target x86_64-unknown-linux-gnu
# Owner go-ahead required; the only networked step:
scripts/m5-build-prewarm.sh apply   <accepted-full-sha> <project-checkout> <project-full-sha> \
  --cargo-manifest src-tauri/Cargo.toml --npm-dir . --ort-target x86_64-unknown-linux-gnu
```

`--cargo-manifest` names a Cargo workspace root (the manifest whose directory holds the
`Cargo.lock` that builds use); a member manifest is refused. Before `apply`, run one `m5 build`
from the project so its repository cache exists, and make sure no build is running: the prewarm
takes all three build slots and refuses while any is busy.

## What it does

On the operator machine the script computes the repository id the same way as the `m5 build`
client (SHA-256 of the realpath of the Git common directory), so every worktree of the project
uses the same cache. It builds a minimal snapshot from the exact revision's Git tree, with Git
run without system or global config, replacement objects, lazy fetches or any transport
(`GIT_ALLOW_PROTOCOL` empty), and blobs read raw (no smudge filters): from each named Cargo
workspace root's subtree only `Cargo.toml`, `Cargo.lock` and `*.rs` files (what Cargo reads to
resolve and fetch; keystores, data and assets are never read), the `Cargo.toml` of each of its
ancestor directories, the root `rust-toolchain.toml`, and `package.json` plus `package-lock.json`
for each npm directory. A `.cargo/config*` in the root or an ancestor, an `.npmrc` in the root
or an npm directory, and any path in the selection with a `.env*`, `secrets`, `.git`, `data`,
`.npmrc` or `.netrc` component are refused from the tree listing; their content is never read or
sent.
Nothing else in the repository is sent, the host refuses any other file name, and `dry-run`
lists every file that `apply` would send. It then checks that snapshot (at most 128 MiB) with the
host's own rules: no `.env*`, `secrets` or `.git` path component, no links, and the lockfile
allowlist below. `dry-run` stops there and prints the plan, including every git source. `apply`
sends the snapshot and the host script from the release over the operator SSH alias, as
`deploy-m5-build.sh` does.

On the M5, root only checks the staged payload, the release marker and the closed builder config,
then runs `scripts/m5-build-prewarm-host.py` as `gille-build`. Root never parses project data. As
the build account the script:

1. refuses unless the build home is the separate filesystem of at most 64 GiB with 6 GiB free,
   the repository cache already exists, no runtime upgrade holds the install lock, and it can
   take all three worker slot locks with no build-account container running. It stops on its own
   after two hours, and stops early when the operator's SSH connection is gone;
2. checks the lockfiles. Cargo: every remote package is from crates.io with a checksum, or from a
   `github.com` repository pinned with `rev = "<full commit>"` (a branch, tag, short rev or the
   default branch is refused, see below); the checked `Cargo.lock` is the one at the
   workspace root, confirmed with `cargo locate-project --workspace` in an offline container;
   `package.workspace` and project `.cargo/config*` files are refused, since they could change
   what builds resolve. npm: lockfile version 2 or 3, no workspaces, no linked or bundled entries,
   no project `.npmrc` or `npm-shrinkwrap.json`, not a member of an ancestor npm workspace,
   every tarball from `https://registry.npmjs.org/` with a `sha512` integrity;
3. downloads exactly the files those lockfiles name, and nothing else: no package manager runs
   with network. One container runs `curl` over https only, without following redirects, on a list
   of URLs the script builds from validated names and versions: `index.crates.io` (index entries),
   `static.crates.io` (crates), `codeload.github.com` (one tarball per pinned commit, so no
   submodules), `registry.npmjs.org` and, with `--ort-target`, `cdn.pyke.io` (ONNX Runtime). That
   container mounts only an empty download directory;
4. verifies every file in private scratch: crate SHA-256 against `Cargo.lock`, the index lines it
   keeps against the same checksum, npm SHA-512 against the lock integrity, and the ONNX Runtime
   archive against the SHA-256 in `dist.txt` (feature set `none`) of the ort-sys crate that was
   just verified. Archives are unpacked with path checks: regular files only (links in a vendored
   git package are dropped), nothing outside the target;
5. stages a Cargo local registry (locked versions only), a Cargo directory source per pinned git
   commit and the unpacked ONNX Runtime under a versioned name, and adds them to the cache from an
   offline container. Index files are a union with what is already there. Because the copy runs
   in the container, a link a build planted in its cache cannot redirect a write to the host.
   Nothing uses the new content yet;
6. adds the npm tarballs with `npm cache add` and proves the result offline, with
   `--network=none`: `cargo fetch --locked --offline` from the project root (as a build runs it)
   with a private `CARGO_HOME` on a 6 GiB tmpfs that holds only the candidate config, and the
   cache mounted read-only, so the proof sees exactly what activation installs; and `npm ci --offline`;
7. only then activates the managed `cargo/config.toml`, which replaces crates.io and every git
   commit prewarmed so far with the local copies. It never sets `ORT_LIB_LOCATION` (see ONNX
   Runtime below). The new file is written before a legacy `cargo/config` is removed. The list of
   git commits is kept in `prewarm-state.json` beside the cache, outside every
   build mount, so a later revision keeps the earlier ones working. It is written as
   `prewarm-state.pending.json` before activation and renamed after it, both with the SHA-256 of
   the config they belong to; the next run compares the live config with both and refuses if it
   matches neither. Vendored git packages and ONNX Runtime directories
   and are immutable once published: a vendored package is fixed by its commit and an ONNX
   Runtime copy by its archive hash, so an existing one is never replaced; an existing copy that
   differs from the verified upstream content makes the run refuse. A new one is copied under a
   hidden name outside the directory Cargo scans and published with a single rename; leftovers of
   a killed copy are removed at the next run. Writes never follow a link a build left in a parent
   directory.

One Cargo config serves every worktree of the project, and nothing checks it again when a build
starts. So nothing in it may be right for one revision and wrong for another:

- Git dependencies must be pinned by full commit (`rev = "<40 hex>"`). Cargo replaces a source by
  repository and selector, and a directory source matches package name and version, not the
  locked commit. With a branch or tag, a revision whose lock moved to another commit would
  silently build the old vendored copy. With a full-commit `rev`, the selector is the commit, so
  a revision pinned to another commit misses the replacement and fails offline instead.
- ONNX Runtime is not in the shared config, because ort-sys does not check the library version.
  Each prewarmed copy is unpacked under `native/onnxruntime-ortsys-<version>-none-<sha>-<target>`
  and the run prints how to use it; a build names the copy matching its own lock, for example
  `m5 build -- env ORT_LIB_LOCATION=/cache/native/onnxruntime-ortsys-2.0.0-rc.12-none-acc1cba79c33-x86_64-unknown-linux-gnu cargo test --locked --offline ...`.
  Several versions can coexist. `--ort-target` also refuses ort features outside the CPU
  (`none`) artifact, such as an execution provider (`cuda`, `webgpu`, ...); the check reads the
  snapshot's manifests and cannot see renamed or transitive feature activation, which is why the
  directory name carries `none`.

Before anything is downloaded, step 2 also refuses:

- on the first prewarm of a repository cache that already holds crates.io downloads, unless the
  owner passes `--replace-cargo-config`: the managed config sends every worktree of the project to
  the local registry, which holds only the prewarmed lockfiles' crates, so other worktrees that
  built offline from the ordinary cache need their own prewarm afterwards;
- unless the owner passes `--replace-cargo-config` after review, an existing unmanaged cache
  Cargo config. With the flag it is kept once as `config.prev`/`config.toml.prev` (an existing
  `.prev` is never overwritten; a different one makes the run refuse) and the managed file
  replaces it. Its settings are not merged, so review it first;
- a cache Cargo config that is a link, larger than 1 MiB, a managed config without
  `prewarm-state.json`, or a managed config that changed since the last prewarm (follow Undo,
  then prewarm again).

A git source is compared the way Cargo compares it: `github.com/Foo/bar.git` and
`github.com/foo/bar` are the same source. A refusal never echoes the rejected source URL, since
private URLs can carry credentials and the output is kept as a receipt.

Every step prints one JSON line, with a heartbeat every 30 seconds. Keep the output as the
receipt in the ticket. A failure before activation leaves the live config as it was (content
added in step 5 stays unused). If the run stops during or after activation (for example a dropped
SSH connection), the outcome is unknown: run the same prewarm again, which compares the live
config with the recorded and pending hashes and finishes or refuses accordingly, before any Undo. Scratch is removed on exit, also after SIGTERM or a dropped SSH connection,
and a leftover from a killed run is removed at the next start.

## Limits

- After the first prewarm, the project's builds read crates only from the local registry. A
  revision whose lockfile names a crate that was never prewarmed fails offline, as before.
- A git dependency must be a standalone package in its repository (no workspace inheritance);
  otherwise the prewarm refuses and names it. It is vendored from GitHub's archive of the pinned
  commit, which is not a checkout: no submodules, links dropped, and the repository's
  `export-ignore`/`export-subst` attributes apply.
- The prewarm guarantees the bytes it adds, not the cache's earlier content. Builds can write
  their own cache (`cargo/registry/src`, `vendor-git/` of other commits, sccache), and Cargo does
  not re-verify unpacked sources. That is the builder's existing model; the prewarm leaves that
  data in place so Undo restores the earlier state. To start from a clean point, remove the
  repository cache with scoped cleanup approval and prewarm again.
- The download container still uses rootless Podman's default outbound network; what it fetches
  is fixed by the URL list, not by an egress filter. curl follows no redirects, and every byte is
  checked against the lockfiles (git tarballs rely on GitHub's TLS and the pinned commit).
- The offline proof is `cargo fetch`, which runs no build script, so linking ONNX Runtime is first
  exercised by the project's own build.
- Downloads are capped at 128 MiB per file (1 GiB for ONNX Runtime) and 3 GiB per run, checked
  while curl runs, and the free-space reserve is checked before staging and before `npm cache add`.
  The npm proof unpacks `node_modules` into a 3 GiB tmpfs, never onto the build volume.
- ONNX Runtime support reads the `dist.txt` layout of ort-sys `2.0.0-rc.12`; other versions are
  refused at `dry-run` until a reviewed change adds them.
  A container whose removal cannot be confirmed keeps the build slots held for up to five minutes
  of retries, then stops the run with an error that asks for operator cleanup. Its `prewarm-active`
  marker stays in `state/locks`, and both the build worker and the next prewarm refuse to start
  while that marker, a surviving launcher, or any `gille-prewarm-*` container remains
  (`INFER-576`), until `podman rm --force` as `gille-build` removes it (after which the next build
  or prewarm confirms absence and clears the marker).
- The manifest checks cover every `Cargo.toml` in the named subtree (fail-closed, so a stale
  lock cannot hide a new member), except a separate project: a directory below the workspace with
  its own `Cargo.lock` and its own `[workspace]` root (so Cargo cannot make it a member), such as
  a separately built helper, whose packages the selected lock does not list. Local crates are
  matched by name, so a separate project sharing a locked crate's name is checked too; that can
  only refuse a prewarm, never pass one. Known limit: with a stale selected lock, a new path
  dependency on such a separate project is not followed at `dry-run`; `apply` then stages the
  hashed downloads but its `cargo fetch --locked` proof refuses the stale lock, so no live
  config is written. Regenerate the lock before prewarming. Its lock is not fetched; name it as its own `--cargo-manifest` to prewarm it. Locked
  local crates with `package.workspace`, and any manifest using the legacy `[project]` table, are
  refused.
- Path dependencies must stay inside the named workspace subtree; a `path = "../shared"`
  outside it is refused at `dry-run`.
- Projects with other registries, npm workspaces or linked packages are refused. Extend the
  allowlist only through a reviewed change in this repository.

## Undo

While no build runs: in the repository cache delete the managed `cargo/config.toml`, then rename
each backup that exists back to its original name (`cargo/config.toml.prev` to
`cargo/config.toml`, `cargo/config.prev` to `cargo/config`). Delete `prewarm-state.json` and
`prewarm-state.pending.json` beside the cache.
`local-registry/`, `vendor-git/` and `native/` then sit unused; removing them, or a whole
repository cache, needs scoped cleanup approval as for other build data.
