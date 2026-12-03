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
| Approvals | `--permission-mode default`: file edits and non-read-only shell commands are forwarded to the owner's app and wait for an answer. Reads/searches inside the working tree and Claude Code's built-in read-only commands run **without** a prompt. Approval is therefore not the boundary for reads; OS permissions are. |
| Isolation between sessions | `--spawn worktree --capacity 3 --no-create-session-in-dir`: every session is created on demand in its own git worktree; no session runs in the base checkout. |
| Secrets and live state | OS permissions are the boundary, verified under the service identity at install (see "OS boundary check"). Claude Code `permissions.deny` is defence in depth only. |
| Network | The Remote Control transport is outbound HTTPS only, with no inbound port. Tools run as `claude-op` are **not** network-confined: they can reach loopback services, including the model backend behind the gateway, without gateway admission or the GPU lease. See "Known gap: loopback". |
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

Run as the admin user after creating the account and **abort the installation if any command
succeeds**. These test access only; they never print contents.

```sh
for p in /etc/gille-inference/gateway /var/lib/gille-inference /var/lib/gille-inference-accounted \
         /home/magnus/home-server-eval; do
  sudo -u claude-op test -r "$p" -a -x "$p" && echo "ACCESSIBLE: $p"
done
id claude-op   # must show only the claude-op group
```

`~/.claude/settings.json` (mode `0600`):

```json
{
  "permissions": {
    "defaultMode": "default",
    "deny": [
      "Read(//etc/gille-inference/**)", "Edit(//etc/gille-inference/**)",
      "Read(//var/lib/gille-inference/**)", "Edit(//var/lib/gille-inference/**)",
      "Read(//var/lib/gille-inference-accounted/**)", "Edit(//var/lib/gille-inference-accounted/**)",
      "Read(//home/magnus/home-server-eval/**)", "Edit(//home/magnus/home-server-eval/**)",
      "Read(**/.env)", "Edit(**/.env)",
      "Read(**/*.key)", "Edit(**/*.key)",
      "Bash(sudo:*)",
      "Bash(curl:*127.0.0.1*)", "Bash(curl:*localhost*)"
    ]
  }
}
```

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
- **Stop:** `systemctl --user disable --now claude-rc`. Sessions go offline; nothing else changes.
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

## Known gap: loopback

`claude-op` can open TCP connections to loopback services, including the model backend that the
gateway fronts, which bypasses gateway admission and the durable GPU lease. The `curl` deny rules
above only cover the obvious command and an approved shell command could still reach it. Until an
OS-level rule (for example an nftables `meta skuid` drop for `claude-op` to loopback service
ports) is installed and verified, sessions on this host must not issue inference or load requests
directly; use the gateway with a scoped key, inside an approved envelope where the GPU is
involved. Tracked as a follow-up to `INFER-540`.

## Acceptance (2026-12-03)

- The host appears as its own Remote Control environment.
- A project-thread session ran as `claude-op` in an isolated worktree.
- A read of the gateway env file was denied by Claude Code before execution (defence in depth
  only; the OS boundary check above is the acceptance criterion).
- No GPU, service or container was touched during setup (an evaluation window was running).
