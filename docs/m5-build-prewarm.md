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
run without system or global config, replacement objects or lazy fetches, and blobs read raw (no
smudge filters): each named Cargo workspace root's subtree, the `Cargo.toml` of each of its
ancestor directories, the root `rust-toolchain.toml`, and `package.json` plus `package-lock.json`
for each npm directory. A `.cargo/config*` in the root or an ancestor, an `.npmrc` in the root
or an npm directory, and any path in the selection with a `.env*`, `secrets`, `.git`, `data`,
`.npmrc` or `.netrc` component are refused from the tree listing; their content is never read or
sent.
Nothing else in the repository is sent. It then checks that snapshot (at most 128 MiB) with the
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
   `github.com` repository pinned to a full commit; the checked `Cargo.lock` is the one at the
   workspace root, confirmed with `cargo locate-project --workspace` in an offline container;
   `package.workspace` and project `.cargo/config*` files are refused, since they could change
   what builds resolve. npm: lockfile version 2 or 3, no workspaces, no linked or bundled entries,
   no project `.npmrc`, every tarball from `https://registry.npmjs.org/` with a `sha512` integrity;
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
   with a private `CARGO_HOME` that holds only the candidate config and the cache mounted
   read-only, so the proof sees exactly what activation installs; and `npm ci --offline`;
7. only then activates the managed `cargo/config.toml`, which replaces crates.io and every git
   source prewarmed so far with the local copies and sets `ORT_LIB_LOCATION`. The new file is
   written before a legacy `cargo/config` is removed. The list of git sources and the ONNX Runtime
   location (version and target) is kept in `prewarm-state.json` beside the cache, outside every
   build mount, so a later revision keeps the earlier ones working. It is written as
   `prewarm-state.pending.json` before activation and renamed after it, both with the SHA-256 of
   the config they belong to; the next run compares the live config with both and refuses if it
   matches neither. Vendored git packages and ONNX Runtime are copied beside the live directory
   and swapped in by rename; a run killed between the two renames is repaired by the next run
   before anything else in that directory changes.

Before anything is downloaded, step 2 also refuses what would make the shared config wrong for
another revision. The first three have no override, because the other revision would keep
building without noticing (a Cargo directory source matches package name and version, not the
locked commit, and ort-sys does not check the library version):

- a git selector (repository plus `rev`, `tag` or `branch`) that the cache already serves at
  another commit. A `rev=` pin is its own selector, so revisions pinned by commit never conflict;
- an ort-sys version or target other than the recorded one, also when `--ort-target` is not given;
- ort features outside the CPU (`none`) artifact this prewarm fetches, such as an execution
  provider (`cuda`, `webgpu`, ...);
- unless the owner passes `--replace-cargo-config` after review, an existing unmanaged cache
  Cargo config. With the flag it is kept once as `config.prev`/`config.toml.prev` (an existing
  `.prev` is never overwritten; a different one makes the run refuse) and the managed file
  replaces it. Its settings are not merged, so review it first;
- a cache Cargo config that is a link, a managed config without `prewarm-state.json`, or a
  managed config that changed since the last prewarm (follow Undo, then prewarm again).

A git selector is compared the way Cargo compares it: `github.com/Foo/bar.git` and
`github.com/foo/bar` are the same source. A refusal never echoes the rejected source URL, since
private URLs can carry credentials and the output is kept as a receipt.

Every step prints one JSON line, with a heartbeat every 30 seconds. Keep the output as the
receipt in the ticket. A failure at any step leaves the live config as it was (content added in
step 5 stays unused). Scratch is removed on exit, also after SIGTERM or a dropped SSH connection,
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
- A new commit for the same git selector, or another ort-sys version, means starting the cache
  over: follow Undo, then prewarm the revision you want.
- The download container still uses rootless Podman's default outbound network; what it fetches
  is fixed by the URL list, not by an egress filter. curl follows no redirects, and every byte is
  checked against the lockfiles (git tarballs rely on GitHub's TLS and the pinned commit).
- ort-sys does not check the library version, so one `ORT_LIB_LOCATION` serves every revision.
  A revision that pins another ort-sys version is refused. The offline proof is
  `cargo fetch`, which runs no build script, so linking ONNX Runtime is first exercised by the
  project's own build.
- Downloads are capped at 128 MiB per file (1 GiB for ONNX Runtime) and 3 GiB per run, checked
  while curl runs. A container that cannot be removed stops the run with an error that asks for
  operator cleanup.
- Projects with other registries, npm workspaces or linked packages are refused. Extend the
  allowlist only through a reviewed change in this repository.

## Undo

While no build runs: in the repository cache delete the managed `cargo/config.toml`, then rename
each backup that exists back to its original name (`cargo/config.toml.prev` to
`cargo/config.toml`, `cargo/config.prev` to `cargo/config`). Delete `prewarm-state.json` and
`prewarm-state.pending.json` beside the cache.
`local-registry/`, `vendor-git/` and `native/` then sit unused; removing them, or a whole
repository cache, needs scoped cleanup approval as for other build data.
