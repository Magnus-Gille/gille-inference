# M5 remote build/test — offline first

Run Linux-compatible checks on the M5 without gateway credentials or GPU inference:

```sh
m5 build -- cargo clippy --workspace --all-targets -- -D warnings
m5 build -- cargo test -p sagascript-core -p sagascript-cli
m5 build -- npm test
m5 build status
m5 build --toolchain 1.99.0 -- cargo check --workspace
m5 build --pull reports/test.xml -- npm test
m5 build --fixture sou40-v1 --receipt "$HOME/fixtures-$(date +%s).json" --pull reports/sou40-receipt.json -- <benchmark command>
```

The command preserves literal arguments after `--`, streams stdout/stderr and returns the remote
command's exit code. Infrastructure/protocol errors are distinct (125). Run from any Git worktree
or subdirectory: the command always starts at the **worktree root**, whichever subdirectory you
invoke it from. For a Cargo workspace that is not at the root, pass `--manifest-path` (for example
`cargo test --manifest-path src-tauri/Cargo.toml`). The snapshot covers the **whole owning
worktree**, including unstaged/untracked nonignored files and tracked deletions. No `.git` metadata is sent. Selected `.env*`, `secrets/**`,
ignored tracked files, links/hardlinks and special files fail closed. Ordinary ignored files are
excluded. Snapshot limit: 128 MiB. Local Python dirfd operations prevent ancestor-symlink traversal.

## One-time installation

Client `1.5.3` is a source release until published; do not substitute npm `latest`:

```sh
# Only after reviewed publication:
npm install --global gille-inference@1.5.3
```

Builds additionally need **Python 3.9+, Git and OpenSSH** locally. Configure SSH alias `m5-build`
for the named M5 host and dedicated `gille-build` user, with host-key verification enabled; never
use the gateway/operator identity for job execution. Optional local `~/.config/m5/build.json`:

```json
{"version":1,"sshTarget":"m5-build"}
```

Without this file, CLI builds use that alias. With the file present, the existing `m5 mcp` bridge
advertises **local** `build_run` (`cwd`, literal `command` array, optional `toolchain`/`pull`). Only
that call stays local; ordinary inference tools retain their existing gateway authentication.
There is no new gateway route or production gateway restart requirement. MCP captures at most
1 MiB per output channel and reports truncation; CLI output remains streamed.

**Host provisioning requires exact-release owner approval.** Before installing the worker, prepare:

- A dedicated unprivileged `gille-build` account (only its own group), subordinate UID/GID ranges,
  lingered user manager and home `/var/lib/gille-build` on a separate **≤64 GiB** filesystem.
  Disk formatting/account/key/image preparation is **not** performed by the installer.
- Rootless Podman, systemd cgroup v2 and a **preloaded immutable image digest**. The illustrative
  [`Containerfile`](../deploy/build/Containerfile) builds Rust 1.99.0/clippy, Node 22, sccache,
  cmake/clang/libclang for native build scripts and Linux Tauri packages; resolve and approve both
  base-image digests and downloads separately. Use the **Debian 13 (trixie)** base variants:
  prebuilt static libraries that projects link (for example ONNX Runtime) need glibc 2.38 or
  newer, and on Debian 12 the link fails on undefined `__isoc23_*` symbols.
  Image/default toolchain choice must match the repository's **current** CI pin, not an old ticket.
- Vendored dependencies or prewarmed **per-repository** Cargo/npm caches. Runtime networking is
  always `none`: missing dependencies/toolchains fail offline, never fetch via host credentials.
  This version does **not** implement registry allowlisted egress or automatic cache warming.
- For crates whose build script downloads a native library, a prewarmed copy and a Cargo
  configuration in the repository cache; see "Build scripts that download binaries" below.
- Owner-attended SSH public-key provisioning. Never copy gateway/provider credentials, Cargo
  credentials or an operator home into the builder image/cache. The installed OpenSSH forced
  command disables shells, forwarding, TTYs, user rc, password and keyboard-interactive login.

When the CI toolchain or native build requirements change, follow the [M5 builder refresh
policy](./m5-builder-refresh.md). The image is refreshed on demand from an explicitly approved
source release and immutable image digest; the worker never pulls or updates an image online.

From the clean accepted-release checkout, preview and then apply only after confirmation:

```sh
scripts/deploy-m5-build.sh dry-run <accepted-full-sha> <builder-image@sha256:digest>
# Explicitly approved host mutation; defaults to the m5 operator SSH alias:
scripts/deploy-m5-build.sh apply <accepted-full-sha> <builder-image@sha256:digest>
# Read-only host check of that already-staged release:
scripts/deploy-m5-build.sh preflight <accepted-full-sha> <builder-image@sha256:digest>
```

The transport ships only regular tracked worker/installer files from `git archive` of the accepted
SHA, into a private root-owned release stage; not mutable worktree bytes. The installer records
prior configs/pointer before mutation, refuses an existing release directory, and installs only
build-specific config, forced SSH command, dedicated slice limits and cleanup timer. It reloads
OpenSSH, **never** gateway/model/tunnel units. A failed apply is not certification: retain its
backup record and require explicit recovery approval. No automated rollback is claimed.

## Build scripts that download binaries

Some crates fetch a prebuilt native library in their build script. That cannot work here: the
container has no network and sets `CARGO_NET_OFFLINE=true`. `ort-sys` (ONNX Runtime) is the known
case. With that variable set it skips both the download and its own download cache, defers the
error to the link step, and the build then fails with `undefined symbol: OrtGetApiBase`.
`cargo check` and `cargo clippy` still pass, because nothing is linked.

The supported route needs no change in the project and none in the worker. It is an operator
prewarm step, done once per repository and per library version:

1. Take the artifact URL and SHA-256 from the crate itself (for `ort-sys`:
   `build/download/dist.txt`, the row for the target and feature set). The project's `Cargo.lock`
   pins the crate, so this is the same binary the project's CI downloads.
2. In one networked container as the build account, with only the repository cache mounted:
   download the artifact, verify the SHA-256, and unpack it under
   `<repo cache>/native/<name>-<version>-<target>/` with a path-checked extractor. Run no
   third-party code in that container. (`ort-sys` archives are a raw LZMA2 stream with a 64 MiB
   dictionary around a plain tar.)
3. Write `<repo cache>/cargo/config.toml`. The container's `CARGO_HOME` is `/cache/cargo`, so
   Cargo reads it for every build of that repository:

   ```toml
   [env]
   ORT_LIB_LOCATION = "/cache/native/onnxruntime-<version>-x86_64-unknown-linux-gnu"
   ```

   `ort-sys` checks an explicit library location before its offline flag and links the static
   library found there.

To undo, delete that `config.toml` and the `native/` directory. The repository cache is writable
by that repository's own build containers, so this adds no new trust: a build could already alter
its own cache.

With an explicit location the crate links whatever library is there and does not check its
version. When the project bumps the crate, repeat the prewarm with the new artifact and a new
versioned path; otherwise tests keep running against the old library.

## Isolation, limits, outputs

At most three worktrees run concurrently; the same worktree refuses overlap. Each gets a private
source/target directory and shares only per-repository Cargo/npm/sccache caches. The installed
user slice caps aggregate CPU to six cores/RAM to 24 GiB/no swap; each container caps two
cores/8 GiB/512 pids, with low CPU/I/O weights, a read-only image, no capabilities, no GPU or
host home/production mounts, no credential environment and no network. Jobs have a 30-minute
wall limit and 256 MiB stream limit. Disconnect/timeout cleanup targets only the server-generated
container ID. Cache correctness remains the toolchain's responsibility, not a routing-quality claim.

`--pull` selects regular relative files only (16 MiB each, 32 MiB total); ignored **generated**
reports may be pulled, but protected paths and unsafe local destinations cannot. Rust's build
outputs live at `/target` (`CARGO_TARGET_DIR`), not inside the snapshot: copy selected binaries
into a workspace `reports/` path inside your sandboxed build command before pulling them.

### Read-only fixtures

`--fixture <id>` (MCP `fixtures`) mounts an owner-imported, pinned input set read-only at
`/fixtures/<id>` for inputs too large for the snapshot, such as public benchmark audio and
models. The worker re-verifies ownership and every SHA-256 before the container starts, reports
the digests (CLI: `--receipt <file>`), and runs at most one fixture job at a time. Fixture IDs and digests are pinned in
the worker; the owner imports them with `scripts/import-m5-build-fixture.py`. See
[saga-m5-benchmark.md](./saga-m5-benchmark.md) (INFER-571).

## What runs where / acceptance / cleanup

**M5:** platform-independent/Linux Rust and Node checks, pinned Linux CI equivalents.
**Mac or GitHub macOS:** Swift/Core ML, Apple targets, ANE benchmarks, signing/notarization and
macOS Tauri bundles. Recognizable macOS-only commands are rejected locally and by the worker;
arbitrary scripts cannot be statically classified. Windows `cargo-xwin` is optional future image
work, not promised by this release.

Local protocol/security tests are **not live acceptance**. Before closing #347, run both Sagascript
commands above on the approved host/image, time a warm small-change rerun (target <2 minutes),
run three distinct worktrees concurrently, and record before/during/after gateway/model latency,
protected unit identity/health and OOM counters. Stop on any anomaly. Exact host facts and receipts
belong in the private operations tracker; publish only sanitized reusable evidence.

The daily timer (including below the admission floor) and build-start cleanup reclaim idle worktree `target` directories after
7 days and the whole idle worktree after 14 days, under the same per-worktree/build-slot
locks. Source snapshots remain until day 14; per-repository dependency caches and lock files
remain. Active builds, recent trees and missing/future usage stamps are never evicted.
There is no automatic disk-pressure eviction of recent work; removing it needs scoped approval. The separate filesystem provides a hard capacity boundary;
new jobs refuse <1 GiB free. To roll back, disable only dedicated build SSH access, drain/stop its
own containers and restore the recorded root configs/pointer and dedicated slice settings with
an approved exact recovery command. Keep production services and caches untouched. Account,
filesystem, key, image, branch and worktree deletion each require scoped cleanup approval.

### Build capacity status

`m5 build status` reports total, used and free bytes, a UTC observation time, the 1 GiB
admission floor and an 8 GiB early-warning threshold. It uses the dedicated build connection
without a shell, source snapshot, gateway credentials, inference, cleanup or cache warming,
and works even below the admission floor. With local build configuration, MCP advertises
`build_status` with the same content-free result. Compare `free_bytes` with
`warning_free_bytes` before launching a large build; the warning is advisory, not a storage
reservation. A low-space build refusal uses `build_capacity_low` and reports observed free,
total and required bytes. Existing workers remain usable for builds without capacity records;
status against an old worker fails explicitly until the separately approved worker upgrade.

The upgraded worker keeps the original record set for successful builds, so older clients keep
working. Capacity records precede only low-space refusals; older clients still refuse those jobs,
while the updated client names the free-space limit. Keep the existing volume ceiling of 64 GiB; use status observations to decide future capacity
changes. Superseded final builder images may be removed only through the refresh policy's
separate approval gate, with the current and rollback identities retained.
