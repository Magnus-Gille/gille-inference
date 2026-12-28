# Hermes Agent for gille-voice on the M5 (INFER-613)

The gille-voice project runs [Hermes Agent](https://github.com/NousResearch/hermes-agent) (Nous
Research, MIT) on the M5 as an always-on Swedish voice assistant. This directory is the locked
environment for it. Requests from other projects are untrusted input (ADR-010): Hermes gets a
narrow, capped sandbox and a scoped guest key, never a general account on the box.

## What runs

| Part | Value |
|---|---|
| Account | `hermes-voice` (system, `/usr/sbin/nologin`, locked password, no groups, no sudo, no cron, no linger, sshd `DenyUsers`, tailscaled LocalAPI denied by ACL, login slice capped) |
| Unit | `hermes-voice.service`: `hermes gateway run` through `launch.py`, with **only** the OpenAI-compatible API server enabled, narrowed to `POST /v1/chat/completions`, `GET /v1/models`, `GET /v1/toolsets` and health. Every other upstream route (`/v1/runs`, `/api/jobs`, sessions, responses, artifacts, browser control, another profile's `/p/<profile>/` ingress) is a 404; `/p/default/` only repeats the allowed routes, with the same key; per-request provider/model choices are ignored; `$HERMES_HOME/.env` is an empty read-only file and `hooks/`, `profiles/`, `plugins/`, `skills/` are empty read-only mounts, so a write to the state cannot add code or config |
| Listener | `<tailnet-ip>:8642`, Bearer `API_SERVER_KEY`; new connections only from `CLIENT_IPS` and the M5's own tailnet address (cgroup BPF + `socket cgroupv2` nft rule). The latter covers local accounts on the M5 (they still need the key) and the phone page's proxy, whose requests `launch.py` admits only when tailscaled names the owner's tailnet login as sender (`HERMES_VOICE_OWNER_LOGIN`, default: the tailnet user the M5 belongs to). Tagged nodes and other tailnet users get 403 even with the key |
| Egress | only `<tailnet-ip>:8080` (the gateway): `IPAddressDeny=any` with the tailnet IP and the clients allowed, plus a UID nftables rule that admits only replies and new TCP to the gateway port. Both are proven before every start (`/etc/hermes-voice/check.sh`, run as root in the unit's cgroup but in the host's mount namespace): a probe from the cgroup must fail with EPERM or time out (kernel 7 drops silently) while a control probe from outside the cgroup gets a fast answer from the same target. `hermes-voice-guard.service` kills the unit within a second if an nftables flush removes its rules; the restart reloads and re-proves them. In that second, and while the guard itself restarts, the cgroup BPF filter still limits traffic to the tailnet IP and the clients |
| Phone page (INFER-617) | `https://<M5 MagicDNS name>:8446/`, served by `tailscale serve` (tailnet only, Tailscale HTTPS certificate, so Safari allows the microphone). `/` is the root-owned static page `/etc/hermes-voice/web/index.html`; `/hermes/*` proxies to `<tailnet-ip>:8642/v1/*`, `/stt` to the gateway's `/v1/audio/transcriptions`. Port 8446 is one Funnel cannot publish, and `install`/`verify` also fail on any Funnel entry for it. tailscaled intercepts serve ports before the kernel, so the host guard needs no new port, and its proxy connects from the M5's own tailnet address. Hermes accepts browser requests only from this origin (`API_SERVER_CORS_ORIGINS`) |
| Gateway key | guest, `scope=inference`, models `qwen4-35b-a3b,whisper-1`, 90 days. Guest traffic is content-blind (no owner content log) |
| Tools | `toolsets: []`, API-server toolset `[memory]`; terminal, file, code execution, browser, web, delegation, cron, skills, MCP disabled. `/etc/hermes-voice/config.yaml` is root-owned and bind-mounted read-only over `$HERMES_HOME/config.yaml` |
| Disk | 2 GiB ext4 image `/var/lib/hermes-voice.img` mounted `nosuid,nodev,noexec` at `/var/lib/hermes-voice`; the agent's only persistent writable path (`ProtectSystem=strict`, `ProtectHome=yes`). `/tmp` (256 MiB), `/var/tmp` (64 MiB) and a private `/dev/shm` (64 MiB, `PrivateIPC`) are RAM-backed and counted in the memory cap. Host UNIX sockets that could carry traffic out (systemd-resolved, D-Bus, snapd, tailscaled) are hidden. Abstract-namespace UNIX sockets cannot be hidden without a private network namespace; none on the M5 is known to carry traffic out. `/var/lib`, `/opt`, `/srv`, `/mnt` and `/media` are empty in the unit except the release (read-only) and the state |
| Code | Hermes `f97608f` (tag `v2026.9.24`) on its own pinned CPython 3.13.18 (python-build-standalone `20261211`, x86_64 only, SHA-256 pinned; Hermes needs 3.11–3.13 and the M5's Ubuntu 26.04 ships only 3.14), dependencies hash-locked from upstream `uv.lock` (`requirements/`) with some packages lifted past published advisories, to the versions upstream's main branch locks; `repin` in `install.sh` changes the three exact pins Hermes sets itself, INFER-756), editable install of a root-owned source tree under `/opt/hermes-voice/<commit>-py<version>-<build id>` (the build id hashes every pin and the build script, so a changed input builds a new release; a finished `install` keeps the current release and the last one before it that passed verification, and deletes the others) (upstream refuses wheel builds). Built by the separate locked account `hermes-voice-build` with network, then owned by root |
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

## The phone page (INFER-617)

`web/index.html` is the push-to-talk voice page for the owner's phone (derived from the gateway's
`/voice` page). Pairing is a one-time link, `https://<M5>:8446/#k=<HERMES_API_KEY>.<GATEWAY_STT_KEY>`,
written by `install` to the handover file as `PHONE_PAIR_URL`. `sudo bash /root/hermes-voice-install.sh pair`
shows it as a QR code in the terminal (needs `qrencode`) for the phone's camera, so the keys never
pass through a clipboard, chat or notes app. A URL fragment is never sent to a
server; the page stores the two keys in the phone's `localStorage`, strips the fragment from the
address bar and history, and offers "Glöm den här enheten". Each request carries only the system
prompt and the new user turn; Hermes keeps the conversation by `X-Hermes-Session-Id` (one per
"Nytt samtal") and long-term memory by `X-Hermes-Session-Key: gille-voice-phone`. Speech output
uses the phone's own Swedish voice (`speechSynthesis`). The page is a stand-in until gille-voice
ships its own client; that client belongs to the gille-voice project.

## Owner steps (root on the M5)

With the accepted merge commit on main (no local checkout is needed or trusted):

```bash
SHA=<accepted-full-sha>
# The installer itself comes from GitHub at that commit into a root-only file, so no local
# checkout's bytes run as root. It fetches the commit again into a fresh root-owned repository
# (objects re-hashed, no foreign git config), stages deploy/hermes-voice from it in /run and
# re-executes the staged copy.
# GitHub serves fork commits by SHA too, so first prove the SHA is on main (main is "ahead" of or
# "identical" to it); only then fetch the installer.
sudo rm -f /root/hermes-voice-install.sh
[[ $SHA =~ ^[0-9a-f]{40}$ ]] \
  && curl -fsS "https://api.github.com/repos/Magnus-Gille/gille-inference/compare/$SHA...main" \
  | grep -Eq '^  "status": "(ahead|identical)",$' \
  && sudo curl -fsSLo /root/hermes-voice-install.sh.tmp "https://raw.githubusercontent.com/Magnus-Gille/gille-inference/$SHA/deploy/hermes-voice/install.sh" \
  && sudo mv /root/hermes-voice-install.sh.tmp /root/hermes-voice-install.sh \
  || echo "STOP: $SHA is not on main (or the download failed); do not continue"
sudo bash /root/hermes-voice-install.sh plan "$SHA"      # read-only preflight (the staged copy checks main again)
sudo bash /root/hermes-voice-install.sh install "$SHA"
sudo bash /root/hermes-voice-install.sh pair               # QR code: scan with the phone, open in Safari
```

Tailnet HTTPS certificates must be on (Tailscale admin console, DNS, HTTPS Certificates); `plan`
warns and `install` stops if they are off. Port 8446 of `tailscale serve` must be free or already
this page's; `install` never overwrites another config there.

Direct API clients (a future gille-voice client on another device) are optional: first
`sudo ALLOW_TCP="22 8080 8642" m5-host-guard apply` (INFER-595), then re-run `install` with
`CLIENT_IPS="<tailnet IPv4> [<more>]"`, and hand over `HERMES_URL`, `HERMES_API_KEY`,
`GATEWAY_URL` and `GATEWAY_STT_KEY` from the same file.

`install` stops at the first failed check and leaves the unit stopped and disabled. It is
idempotent: re-running keeps the release, the image, the data and the keys, re-renders config and
rules (for example after a client address change) and verifies again. `verify` re-runs every check.

## Keys

`install` mints `gille-voice-hermes-<stamp>` (qwen4-35b-a3b, whisper-1) and
`gille-voice-client-<stamp>` (whisper-1) once, as `gille-gateway` against the live keystore
(deploy/README.md "Rollback"). The Hermes key lives only in `/etc/hermes-voice/secrets.env`
(root 0600, read by systemd); the client settings in `/etc/hermes-voice/handover/client.env`
(root 0600, masked from the unit). Neither is printed. Rotation before the 90 days run out: revoke
both (`gwcli keys revoke --alias …`, deploy/README.md "Rollback"), delete the two files, re-run `install`.

## Remove

`sudo bash /root/hermes-voice-install.sh remove` turns off the phone page (`tailscale serve
--https=8446 off`, only when port 8446 holds nothing else), stops and disables the unit and its
guard and drops its nft tables. Then revoke both keys. Data, image, release and accounts stay until the owner deletes them:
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
  the launcher narrows. It also drops `repin` and takes the new release's own lock.
- One published advisory remains in the lock (2026-12-28): Pillow GHSA-rr9w-vmjp-9cg9, a crash in
  `ImageMath`, with no fixed release yet. Hermes does not use `ImageMath`.
- Anyone with `HERMES_API_KEY` can chat as the assistant and read its memory. Keep the client file
  and the pairing link off tickets and chat; rotate on loss (a lost phone: rotate both keys).
- Any tailnet device can load the page. `/hermes` also needs the owner's tailnet login; `/stt` needs
  only its key, which reaches nothing but `whisper-1`.
- Safari may keep the pairing URL (with the keys) in its global history even though the page strips
  it from the address bar; clear it from history after pairing, and rotate the keys if the phone is lost.
- Issuing the tailnet HTTPS certificate publishes the M5's MagicDNS name in Certificate
  Transparency logs (a name only; the page is reachable from the tailnet alone).
- Renaming the M5 or the tailnet changes the page's origin: Hermes then refuses the old origin and
  the phone loses its stored keys. Re-run `install`, then `pair` again. The serve entries under the
  old name stay (unreachable); `install` names them, and `tailscale serve get-config`/`set-config`
  clears them.
- `install` records the ports it serves in `/etc/hermes-voice/served`. If a later version uses other
  ports, `install` and `remove` turn off the page on the old one, unless that port also holds entries
  that are not this page's; then they name them and leave it. The old
  port stays in the record until it is clear, so the next run tries again.
- `install` records the owner's tailnet login in `/etc/hermes-voice/owner`; `verify` and `pair` use
  it. `OWNER_LOGIN=<login>` on `install` overrides it (needed on a tagged node).
- `install` re-renders the client allow-list from `CLIENT_IPS` each run: re-running it without the
  variable drops direct clients added earlier.
- Hermes tries optional network calls (update checks, lazy package installs); they fail closed.
