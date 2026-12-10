# M5 build cache prewarm

Builds on the M5 builder have no network (see [M5 remote build/test](./m5-remote-build.md)). A
project whose lockfile moves ahead of its repository cache fails offline, for example with
`serde_json 1.0.157` missing or npm `ENOTCACHED`. This page is the owner-run step that fills one
project's cache for one exact revision. It changes nothing in the worker, the SSH forced command,
the image or the build containers. Builds keep `--network=none` and npm install scripts stay off.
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

Before `apply`, run one `m5 build` from the project so its repository cache exists, and make sure
no build is running: the prewarm takes all three build slots and refuses while any is busy.

## What it does

On the operator machine the script computes the repository id the same way as the `m5 build`
client (SHA-256 of the realpath of the Git common directory), so every worktree of the project
uses the same cache. It makes a `git archive` of the exact revision (at most 128 MiB) and checks
that archive with the host's own rules before anything is sent: no `.env*`, `secrets` or `.git`
path component, no links, and the lockfile allowlist below. `dry-run` stops there. `apply` sends
the archive and the host script from the release over the operator SSH alias, as
`deploy-m5-build.sh` does.

On the M5, root only checks the staged payload, the release marker and the closed builder config,
then runs `scripts/m5-build-prewarm-host.py` as `gille-build`. Root never parses project data. As
the build account the script:

1. refuses unless the build home is the separate filesystem of at most 64 GiB with 4 GiB free,
   the repository cache already exists, and it can take all three worker slot locks with no
   build-account container running;
2. checks the lockfiles. Cargo: every remote package is from crates.io with a checksum, or from a
   `github.com` repository pinned to a full commit; the checked `Cargo.lock` is the one at the
   workspace root, confirmed with `cargo locate-project --workspace` in an offline container, and
   `package.workspace` is refused. npm: lockfile version 2 or 3, no workspaces, no linked or
   bundled entries, every tarball from `https://registry.npmjs.org/` with a `sha512` integrity;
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
   commit, the unpacked ONNX Runtime under a versioned name, and a managed `cargo/config.toml`
   that replaces crates.io and each git source with them and sets `ORT_LIB_LOCATION`. An offline
   container merges this into the cache: index files are a union with what is already there, so
   earlier prewarmed revisions keep working, and the previous config is kept as
   `config.toml.prev` (not overwritten when a rerun writes the same config). Because the merge
   runs in the container, a link a build planted in its cache cannot redirect a write to the host;
6. adds the npm tarballs with `npm cache add` and proves the result offline, with
   `--network=none`: `cargo fetch --locked --offline` and `npm ci --offline` against the cache.

Every step prints one JSON line. Keep the output as the receipt in the ticket. A failure before
step 5 leaves the cache untouched; scratch is removed on exit, also after SIGTERM or a dropped
SSH connection, and a leftover from a killed run is removed at the next start.

## Limits

- After the first prewarm, the project's builds read crates only from the local registry. A
  revision whose lockfile names a crate that was never prewarmed fails offline, as before.
- A git dependency must be a standalone package in its repository (no workspace inheritance);
  otherwise the prewarm refuses and names it.
- The download container still uses rootless Podman's default outbound network; what it fetches
  is fixed by the URL list, not by an egress filter. curl follows no redirects, and every byte is
  checked against the lockfiles (git tarballs rely on GitHub's TLS and the pinned commit).
- A new ort-sys version needs `--ort-target` again. Without it the managed config has no
  `ORT_LIB_LOCATION`.
- Projects with other registries, npm workspaces or linked packages are refused. Extend the
  allowlist only through a reviewed change in this repository.

## Undo

Restore `cargo/config.toml.prev` as `cargo/config.toml` in the repository cache (or delete the
managed file to fall back to Cargo's own cache). `local-registry/`, `vendor-git/` and `native/`
then sit unused; removing them, or a whole repository cache, needs scoped cleanup approval as
for other build data.
