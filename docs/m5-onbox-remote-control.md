# On-box Claude Code Remote Control on the M5

Box-level agent work on the M5 (inspection, measurement-window checks, container status) can run
in a Claude Code Remote Control server **on the M5 itself**, so it no longer depends on the owner's
laptop being online and reaching the box over `ssh`. Tracked in `INFER-540`.

This is an operator convenience, not part of the gateway. It never serves inference, does not
touch the gateway process, and holds no gateway key.

**Where the content goes.** Commands run on the M5, but the session transcript, including tool
calls and their output, is processed and stored by Anthropic as an ordinary Claude Code session.
Use this path only for work whose inputs and outputs are already approved for that handling. Owner
content, guest traffic, prompts/responses from logs, secrets and live databases must not be read
into a session; local-only inspection stays on a local route (see `AGENTS.md`, "Guest traffic
stays content-blind" and "Secrets and live state never enter Git").

## Contract

| Property | Setting |
| --- | --- |
| Account | Dedicated system user (here `claude-op`), only its own group. Not in `sudo`, `gille-gateway`, `render`, `video`, `docker` or `lxd`. Home `0750`. Lingering enabled. |
| Authority | No sudo. Root operations (GPU lease, deploys, service restarts, user/package changes) stay on the owner route. |
| Authentication | The owner's claude.ai subscription via `claude auth login`. Remote Control rejects API keys, `CLAUDE_CODE_OAUTH_TOKEN` and `setup-token`; do not set `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL` or `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` for the account. |
| Approvals | `--permission-mode default`, with deny rules and the disabled bypass/auto modes in a **root-owned managed settings file** that sessions cannot edit. File edits and non-read-only shell commands are forwarded to the owner's app and wait for an answer. Reads/searches inside the working tree and Claude Code's built-in read-only commands run **without** a prompt, so approval is not the boundary for reads; OS permissions are. A client that starts a session in an auto mode must be refused by the managed settings; this is an acceptance check, not an assumption. |
| Subscription credential | Stored by `claude auth login` under `~/.claude` of `claude-op`, the same identity that runs session tools. Filesystem ownership therefore does not protect it from an approved command. Accepted residual risk: the token is the owner's revocable subscription login, it grants no gateway, owner-key or root authority, and a deny rule blocks the direct read path. Revoke it from claude.ai account settings if a session is suspected of misuse. |
| Isolation between sessions | `--spawn worktree --capacity 3 --no-create-session-in-dir`: every session is created on demand in its own git worktree; no session runs in the base checkout. |
| Secrets and live state | OS permissions are the boundary, verified under the service identity at install (see "OS boundary check"). Claude Code `permissions.deny` is defence in depth only. |
| Network | The Remote Control transport is outbound HTTPS only, with no inbound port. An OS firewall rule keyed on the `claude-op` UID rejects loopback TCP except the gateway port, so tools cannot reach the model backend around gateway admission or the GPU lease. This is a **prerequisite** for starting the service (see "Loopback isolation"). |
| Supervision | systemd **user** unit that starts the server in a **dedicated** tmux socket, `Restart=always`. |

All invariants in `AGENTS.md` still apply: the serial GPU and its lease, controlled-evaluation
envelopes, and "no production change without the owner's written yes".

## Installation (owner, one time)

Steps that create accounts or start the server are performed by the owner, not by an agent.

```sh
# as the admin user
sudo useradd --system --create-home --home-dir /home/claude-op --shell /bin/bash --user-group claude-op
sudo chmod 750 /home/claude-op
sudo loginctl enable-linger claude-op
sudo -iu claude-op

# as claude-op
curl -fsSL https://claude.ai/install.sh | bash
git clone https://github.com/Magnus-Gille/gille-inference.git ~/work/gille-inference
~/.local/bin/claude auth login   # choose the claude.ai subscription; `claude` may not be on PATH yet
```

### OS boundary check

Run as the admin user after creating the account. It tests access to the protected files and
directories themselves, never prints contents, and fails closed: an unexpected access **or** an
inconclusive result (missing identity, missing path, failing `sudo`) aborts the installation.

```sh
set -u
fail=0
[ "$(id -nG claude-op)" = "claude-op" ] || { echo "ABORT: claude-op has extra groups"; fail=1; }
sudo -u claude-op true || { echo "ABORT: cannot run checks as claude-op"; fail=1; }
for f in /etc/gille-inference/gateway/gateway.env; do
  sudo test -f "$f" || { echo "INCONCLUSIVE: $f missing"; fail=1; continue; }
  sudo -u claude-op test -r "$f" && { echo "ACCESSIBLE: $f"; fail=1; }
done
for d in /etc/gille-inference/gateway /var/lib/gille-inference/gateway/data \
         /var/lib/gille-inference/routing /var/lib/gille-inference-accounted \
         /home/magnus/home-server-eval; do
  sudo test -d "$d" || { echo "INCONCLUSIVE: $d missing"; fail=1; continue; }
  sudo -u claude-op test -r "$d" && { echo "LISTABLE: $d"; fail=1; }
  sudo -u claude-op test -x "$d" && { echo "TRAVERSABLE: $d"; fail=1; }
done
[ "$fail" = 0 ] && echo "boundary OK" || echo "ABORT: do not continue"
```

Adjust the path list to the host's actual layout (gateway env file and the state root written by
`migrate_gateway_state` in `scripts/service-isolation.sh`); a path that does not exist must be
removed from the list deliberately, not skipped.

### Managed settings (root-owned)

Put the policy in Claude Code's managed settings file, `/etc/claude-code/managed-settings.json`
(`root:root 0644`), which takes precedence over user and project settings and cannot be edited by
`claude-op`. Use the key that disables auto mode where the installed Claude Code version supports
it (check its settings documentation); if none exists, record that and rely on the acceptance check.

```json
{
  "permissions": {
    "defaultMode": "default",
    "disableBypassPermissionsMode": "disable",
    "deny": [
      "Read(//etc/gille-inference/**)", "Edit(//etc/gille-inference/**)",
      "Read(//var/lib/gille-inference/**)", "Edit(//var/lib/gille-inference/**)",
      "Read(//var/lib/gille-inference-accounted/**)", "Edit(//var/lib/gille-inference-accounted/**)",
      "Read(//home/magnus/home-server-eval/**)", "Edit(//home/magnus/home-server-eval/**)",
      "Read(**/.env)", "Edit(**/.env)",
      "Read(**/*.key)", "Edit(**/*.key)",
      "Read(~/.claude/.credentials.json)", "Edit(~/.claude/.credentials.json)",
      "Bash(sudo *)",
      "Bash(curl *127.0.0.1*)", "Bash(curl *localhost*)"
    ]
  }
}
```

### Loopback isolation (prerequisite)

Without it, `claude-op` can open TCP connections to loopback services, including the model backend
the gateway fronts, bypassing gateway admission and the durable GPU lease; deny rules on `curl`
only cover the obvious command. Install a UID-keyed rule **before** the first start. Example with
nftables (persist it in the host's nftables configuration; adjust the gateway port):

```sh
sudo nft add table inet claude_op
sudo nft add chain inet claude_op out '{ type filter hook output priority 0; policy accept; }'
sudo nft add rule inet claude_op out meta skuid claude-op oifname lo tcp dport != 8080 reject
```

Verify under the service identity without sending an inference request: a TCP connect to the
backend port must be refused, and the gateway health endpoint must still answer.

```sh
sudo -u claude-op bash -c 'exec 3<>/dev/tcp/127.0.0.1/8091' && echo "ABORT: backend reachable"
sudo -u claude-op curl -fsS -o /dev/null http://127.0.0.1:8080/healthz && echo "gateway reachable"
```

The gateway is reachable on purpose; requests through it still need a key and pass admission.
`claude-op` holds no gateway key by default.

### First start and workspace trust

Started without a terminal, `claude remote-control` exits with `Workspace not trusted`
([anthropics/claude-code#53606](https://github.com/anthropics/claude-code/issues/53606)). Start it
once interactively in the working directory, answer `y` to the trust and "Enable Remote Control"
prompts, then detach:

```sh
export TERM=xterm-256color   # see "Terminal type" below
cd ~/work/gille-inference
tmux -L claude-rc new -s rc
~/.local/bin/claude remote-control --name m5 --spawn worktree --capacity 3 --no-create-session-in-dir --permission-mode default
# Ctrl-b d
```

### systemd user unit

`~/.config/systemd/user/claude-rc.service`:

```ini
[Unit]
Description=Claude remote-control (m5)
[Service]
Type=forking
WorkingDirectory=%h/work/gille-inference
Environment=TERM=xterm-256color
ExecStart=/usr/bin/tmux -L claude-rc new-session -d -s rc %h/.local/bin/claude remote-control --name m5 --spawn worktree --capacity 3 --no-create-session-in-dir --permission-mode default
ExecStop=/usr/bin/tmux -L claude-rc kill-server
Restart=always
RestartSec=30
[Install]
WantedBy=default.target
```

```sh
export XDG_RUNTIME_DIR=/run/user/$(id -u)   # needed after sudo -iu
tmux -L claude-rc kill-server                # stop the manual one
systemctl --user daemon-reload && systemctl --user enable --now claude-rc
tmux -L claude-rc attach -t rc               # should show "Connected"; Ctrl-b d
```

The dedicated socket (`-L claude-rc`) holds only the `rc` session, so when the server exits the
tmux server exits too and `Restart=always` fires. On the default socket another tmux session would
keep the server alive and hide the exit from systemd.

## Operation

- **Status:** `systemctl --user status claude-rc` and `tmux -L claude-rc attach -t rc` as `claude-op`.
- **Stop or reboot:** with `--no-create-session-in-dir`, stopping the server archives its sessions
  and they are not resumed when it starts again. Finish or hand over work in open sessions before
  `systemctl --user disable --now claude-rc`, a unit restart or a planned reboot.
- **Update:** Claude Code auto-updates under `~/.local`; restart the unit after a major update.
- **Re-login:** when the subscription login expires, run `claude auth login` as `claude-op`, then
  restart the unit.
- **Network loss:** server mode exits after roughly ten minutes offline; the unit restarts it.
- **Removal:** stop the unit, then `sudo loginctl disable-linger claude-op && sudo userdel -r claude-op`.

### Terminal type

Terminals such as Ghostty set `TERM=xterm-ghostty`, which the M5 has no terminfo for, so tmux
refuses with `missing or unsuitable terminal`. Use `export TERM=xterm-256color` in that shell. (An
unprivileged `tic` installs the entry only for the user who runs it; a system-wide entry is a root
change.)

## Acceptance

The installation is accepted only when all of these hold:

1. OS boundary check prints `boundary OK`.
2. Loopback check: backend connect refused, gateway reachable.
3. Managed settings are `root:root 0644` and `claude-op` cannot write them.
4. From a project thread, a session on the host asking to create a harmless file in its worktree
   waits for approval in the app; a session cannot be started in an auto or bypass mode.
5. `Bash(curl *localhost*)` and `Bash(curl *127.0.0.1*)` are refused by Claude Code.
6. After `systemctl --user restart claude-rc` the host reappears as a Remote Control environment.

Status on 2026-12-03: the host appeared as its own environment and a project-thread session ran as
`claude-op` in an isolated worktree, with a read of the gateway env file refused by Claude Code (a
defence-in-depth check only). No GPU, service or container was touched (an evaluation window was
running). Checks 1–5 and the managed settings/loopback prerequisites are tracked in `INFER-540`.
