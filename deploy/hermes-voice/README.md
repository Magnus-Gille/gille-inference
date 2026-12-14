# Hermes Agent for gille-voice on the M5 (INFER-613)

The gille-voice project runs [Hermes Agent](https://github.com/NousResearch/hermes-agent) (Nous
Research, MIT) on the M5 as an always-on Swedish voice assistant. This directory is the locked
environment for it. Requests from other projects are untrusted input (ADR-010): Hermes gets a
narrow, capped sandbox and a scoped guest key, never a general account on the box.

## What runs

| Part | Value |
|---|---|
| Account | `hermes-voice` (system, `/usr/sbin/nologin`, locked password, no groups, no sudo, no cron, no linger, sshd `DenyUsers`, tailscaled LocalAPI denied by ACL, login slice capped) |
| Unit | `hermes-voice.service`: `hermes gateway run` through `launch.py`, with **only** the OpenAI-compatible API server enabled, narrowed to `POST /v1/chat/completions`, `GET /v1/models`, `GET /v1/toolsets` and health. Every other upstream route (`/v1/runs`, `/api/jobs`, sessions, responses, artifacts, browser control, `/p/<profile>/` ingress) is a 404; per-request provider/model choices are ignored; `$HERMES_HOME/.env` is an empty read-only file and `hooks/`, `profiles/`, `plugins/`, `skills/` are empty read-only mounts, so a write to the state cannot add code or config |
| Listener | `<tailnet-ip>:8642`, Bearer `API_SERVER_KEY`; new connections only from `CLIENT_IPS` and the M5's own tailnet address (cgroup BPF + `socket cgroupv2` nft rule). The latter means any local account on the M5 can connect too; it still needs the key |
| Egress | only `<tailnet-ip>:8080` (the gateway): `IPAddressDeny=any` with the tailnet IP and the clients allowed, plus a UID nftables rule that admits only replies and new TCP to the gateway port. Both are proven before every start (`/etc/hermes-voice/check.sh`); the BPF probe must fail with EPERM. `hermes-voice-guard.service` kills the unit within a second if an nftables flush removes its rules; the restart reloads and re-proves them. In that second, and while the guard itself restarts, the cgroup BPF filter still limits traffic to the tailnet IP and the clients |
| Gateway key | guest, `scope=inference`, models `qwen4-35b-a3b,whisper-1`, 90 days. Guest traffic is content-blind (no owner content log) |
| Tools | `toolsets: []`, API-server toolset `[memory]`; terminal, file, code execution, browser, web, delegation, cron, skills, MCP disabled. `/etc/hermes-voice/config.yaml` is root-owned and bind-mounted read-only over `$HERMES_HOME/config.yaml` |
| Disk | 2 GiB ext4 image `/var/lib/hermes-voice.img` mounted `nosuid,nodev,noexec` at `/var/lib/hermes-voice`; the agent's only persistent writable path (`ProtectSystem=strict`, `ProtectHome=yes`). `/tmp` (256 MiB), `/var/tmp` (64 MiB) and a private `/dev/shm` (64 MiB, `PrivateIPC`) are RAM-backed and counted in the memory cap. Host UNIX sockets that could carry traffic out (systemd-resolved, D-Bus, snapd, tailscaled) are hidden. Abstract-namespace UNIX sockets cannot be hidden without a private network namespace; none on the M5 is known to carry traffic out. `/var/lib`, `/opt`, `/srv`, `/mnt` and `/media` are empty in the unit except the release (read-only) and the state |
| Code | Hermes `f97608f` (tag `v2026.9.24`), dependencies hash-locked from upstream `uv.lock` (`requirements/`), editable install of a root-owned source tree under `/opt/hermes-voice/<commit>` (upstream refuses wheel builds). Built by the separate locked account `hermes-voice-build` with network, then owned by root |
| TTS | Piper 1.8.0 (CPU) with `sv-se-nst-medium` (CC0, KBLab/NST), pinned by SHA-256; `tts.provider: piper`. `edge-tts` is not installed, so nothing goes to Microsoft's cloud. With the chat-only surface nothing on the server speaks to the client yet: the client runs Piper itself (below) |
| Caps | `MemoryHigh=3G`, `MemoryMax=4G`, no swap, `CPUQuota=400%`, `TasksMax=256`, `OOMScoreAdjust=800` |

No GPU, model, backend, gateway code or other project's files are touched. The only gateway change
is two new keys.

## Why only the API server (the Pi question)

Read in upstream source (2026-12-14; details in the INFER-613 ticket comment):

- `capture: client` exists only for the **wake word** (`wake_word.capture`): Hermes Desktop streams
  16 kHz PCM through the `wake.feed` RPC over the dashboard's `/api/ws`. Push-to-talk still opens
  the microphone on the server (upstream issue #90051 is open).
- Remote voice otherwise runs through the Desktop app (client-direct) or the dashboard's
  `/api/audio/*` relay. Desktop has no arm64 build, so it cannot run on a Pi.
- The **dashboard is an admin surface** (`/api/console` runs Hermes commands, `/api/pty`,
  config editing): a client with its login could re-enable shell and file tools. It is not started.
- The API server has no config editing (`admin_config_rw: false`), but upstream it also serves
  `/v1/runs` (whose body can carry a client-built "room execution policy" that replaces the
  configured toolsets, checked only by an unkeyed digest), `/api/jobs` (unattended cron agents) and
  per-request provider/model switching. `launch.py` therefore registers only the chat routes. Chat
  keeps its memory per conversation via `X-Hermes-Session-Id`.

So the client does the audio: record → `POST $GATEWAY_URL/audio/transcriptions` (`whisper-1`,
`language=sv`, with `GATEWAY_STT_KEY`, which reaches nothing else) → `POST $HERMES_URL/chat/completions`
(`Authorization: Bearer $HERMES_API_KEY`, `X-Hermes-Session-Id: <stable id>`) → Piper on the client
with a Swedish voice → speaker. Server-side TTS for the client needs its own narrow endpoint and is a
follow-up ticket, not the dashboard.

## Owner steps (root on the M5)

From a plain checkout of the accepted merge commit on main (not a worktree, not another project's):

```bash
git fetch origin && git checkout --detach <accepted-sha>
sudo ALLOW_TCP="22 8080 8642" m5-host-guard apply          # open the tailnet port (INFER-595)
sudo bash deploy/hermes-voice/install.sh plan               # read-only preflight
sudo CLIENT_IPS="<tailnet IPv4 of the client> [<more>]" bash deploy/hermes-voice/install.sh install   # empty = M5 only
sudo cat /etc/hermes-voice/handover/client.env              # copy to the client out of band
```

`install` stops at the first failed check and leaves the unit stopped and disabled. It is
idempotent: re-running keeps the release, the image, the data and the keys, re-renders config and
rules (for example after a client address change) and verifies again. `verify` re-runs every check.

## Keys

`install` mints `gille-voice-hermes-<stamp>` (qwen4-35b-a3b, whisper-1) and
`gille-voice-client-<stamp>` (whisper-1) once, as `gille-gateway` against the live keystore
(deploy/README.md "Rollback"). The Hermes key lives only in `/etc/hermes-voice/secrets.env`
(root 0600, read by systemd); the client settings in `/etc/hermes-voice/handover/client.env`
(root 0600, masked from the unit). Neither is printed. Rotation before the 90 days run out: revoke
both (`keys revoke --alias …`), delete the two files, re-run `install`.

## Remove

`sudo bash deploy/hermes-voice/install.sh remove` stops and disables the unit and its guard and
drops its nft tables. Then revoke both keys. Data, image, release and accounts stay until the owner deletes them:
`systemctl disable --now "$(systemd-escape -p --suffix=mount /var/lib/hermes-voice)"; rm /var/lib/hermes-voice.img; rm -rf
/opt/hermes-voice /etc/hermes-voice; userdel hermes-voice; userdel hermes-voice-build`, and the
drop-ins named `49-hermes-voice*`.

## Residual risks

- Hermes is a large, fast-moving codebase; the app-level tool switch is defence in depth only. The
  boundary is the OS sandbox: even with a shell, the agent reaches only the gateway (with a key
  limited to two models), its own 2 GiB, 4 GiB of memory, and no account's private files (it can
  still read world-readable system files under `/etc` and `/usr`).
- `launch.py` patches upstream internals of the pinned commit and fails closed when they change.
  A Hermes upgrade is a reviewed change of `HERMES_COMMIT` that re-checks every route and option
  the launcher narrows.
- Anyone with `HERMES_API_KEY` can chat as the assistant and read its memory. Keep the client file
  off tickets and chat; rotate on loss.
- Hermes tries optional network calls (update checks, lazy package installs); they fail closed.
