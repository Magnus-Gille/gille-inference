# M5 build cache prewarm

Builds on the M5 builder have no network (see [M5 remote build/test](./m5-remote-build.md)). A
project whose lockfile moves ahead of its repository cache fails offline, for example with
`serde_json 1.0.157` missing or npm `ENOTCACHED`. This page is the owner-run step that fills one
project's cache for one exact revision. It changes nothing in the worker, the SSH forced command,
the image or the build containers. Builds keep `--network=none` and npm install scripts stay off.
Tracked in INFER-572.

## What it does

`scripts/m5-build-prewarm.sh` runs on the operator machine. It needs a clean gille-inference
checkout at the accepted release, the project checkout and the project's full revision SHA:

```sh
scripts/m5-build-prewarm.sh dry-run <accepted-full-sha> <project-checkout> <project-full-sha> \
  --cargo-manifest src-tauri/Cargo.toml --npm-dir . --ort-target x86_64-unknown-linux-gnu
# Owner go-ahead required; the only networked step:
scripts/m5-build-prewarm.sh apply   <accepted-full-sha> <project-checkout> <project-full-sha> \
  --cargo-manifest src-tauri/Cargo.toml --npm-dir . --ort-target x86_64-unknown-linux-gnu
```

1. It computes the repository id the same way as the `m5 build` client (SHA-256 of the realpath of
   the Git common directory), so every worktree of the project uses the same cache.
2. It makes a `git archive` of the exact project revision. It refuses `.env*`, `secrets/` and
   `.git` paths and anything above 128 MiB, as the client does.
3. `dry-run` stops after a local lockfile check. `apply` sends the archive and the reviewed host
   script from the release to the M5 over the operator SSH alias, as `deploy-m5-build.sh` does.

On the M5, root only checks the staged payload, the release marker and the closed builder config,
then runs `scripts/m5-build-prewarm-host.py` as `gille-build`. Root never parses project data. As
the build account the script:

- requires the repository cache to exist already (run one `m5 build` from the project first) and
  at least 4 GiB free on the build filesystem;
- checks every lockfile source against a fixed allowlist before any network access: crates.io
  with a checksum, `github.com` git sources pinned to a full commit, and npm packages resolved
  from `https://registry.npmjs.org/` with `sha512` integrity. Anything else, npm workspaces and
  linked or bundled npm entries are refused with the package name;
- parks the cache's own `cargo/config` and `cargo/config.toml` during the fetch, because builds can
  write their cache and those files could name a compiler wrapper;
- runs `cargo fetch --locked` and `npm ci --ignore-scripts` in one-shot containers of the installed
  builder image. These are networked through rootless Podman's default user-mode network and are
  otherwise locked down like a build: read-only root, no capabilities, no new privileges, 2 CPUs,
  8 GiB, 512 pids, 30 minutes. Cargo runs with its working directory outside the snapshot, so a
  repository `.cargo/config.toml` or `rust-toolchain.toml` is not read; the toolchain is pinned
  from `rust-toolchain.toml` with `RUSTUP_TOOLCHAIN` and auto-install off. npm sees only copies of
  `package.json` and `package-lock.json`, no `.npmrc`;
- with `--ort-target`, takes the ONNX Runtime artifact from the ort-sys crate in the cache after
  checking that crate against its `Cargo.lock` checksum. It downloads only from
  `https://cdn.pyke.io/0/pyke:ort-rs/`, checks the SHA-256 from `dist.txt` (feature set `none`),
  unpacks the raw LZMA2 stream with a path-checked extractor that accepts regular files only, and
  writes `cargo/config.toml` with `ORT_LIB_LOCATION` pointing at a new versioned directory under
  `/cache/native/`. The previous config is kept as `config.toml.prev`;
- proves the result offline: `cargo fetch --locked --offline` and `npm ci --offline` with
  `--network=none`. A missing package fails this step with its name and version.

The script prints one JSON line per step. Keep the output as the receipt in the ticket.

## Limits

- The lockfile allowlist limits what the networked containers are asked to fetch. It is not an
  egress filter: Cargo and npm from the pinned image are trusted to fetch only what the lockfile
  names. No project code runs: `cargo fetch` runs no build scripts and npm scripts are off.
- Only the cache of the named repository is written. It is already writable by that repository's
  own builds, so this adds no new trust.
- A dependency bump in the project needs a new prewarm. A new ort-sys version needs
  `--ort-target` again; without it the old `ORT_LIB_LOCATION` stays in place.
- Projects with npm workspaces, linked packages or other registries are refused. Extend the
  allowlist only through a reviewed change in this repository.

## Undo

Delete the new directory under `<repo cache>/native/` and restore `cargo/config.toml.prev` as
`cargo/config.toml`. Downloaded crates and npm tarballs stay in the cache; they are content
addressed and only used when a lockfile names them. Removing a whole repository cache needs
scoped cleanup approval as for other build data.
