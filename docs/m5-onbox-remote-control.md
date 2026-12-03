# On-box Claude Code Remote Control on the M5

Box-level agent work on the M5 (inspection, measurement-window checks, container status) can run
in a Claude Code Remote Control server **on the M5 itself**, so it no longer depends on the owner's
laptop being online and reaching the box over `ssh`. Tracked in `INFER-540`.

This is an operator convenience, not part of the gateway. It never serves inference, does not
touch the gateway process, and holds no gateway key.

## Contract

| Property | Setting |
| --- | --- |
| Account | Dedicated system user (here `claude-op`), only its own group. Not in `sudo`, `gille-gateway`, `render`, `video`, `docker` or `lxd`. Home `0750`. Lingering enabled. |
| Authority | No sudo. Root operations (GPU lease, deploys, service restarts, user/package changes) stay on the owner route. |
| Authentication | The owner's claude.ai subscription via `claude auth login`. Remote Control rejects API keys, `CLAUDE_CODE_OAUTH_TOKEN` and `setup-token`; do not set `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL` or `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` for the account. |
| Approvals | `--permission-mode default`: every tool call is forwarded to the owner's app and waits for an answer. |
| Isolation between sessions | `--spawn worktree --capacity 3`: each session gets its own git worktree of a checkout in the account's home. |
| Secrets | OS permissions are the boundary: the gateway env directory is `root:gille-gateway 0750` and the live data directory is owner-only `0700`. Claude Code `permissions.deny` is defence in depth only. |
| Network | Outbound HTTPS to Anthropic only; no inbound port. |
| Supervision | systemd **user** unit that starts the server inside tmux, `Restart=always`. |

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
claude auth login            # choose the claude.ai subscription
```

`~/.claude/settings.json` (mode `0600`):

```json
{
  "permissions": {
    "defaultMode": "default",
    "deny": [
      "Read(//etc/gille-inference/**)", "Edit(//etc/gille-inference/**)",
      "Read(//home/magnus/home-server-eval/data/**)", "Edit(//home/magnus/home-server-eval/data/**)",
      "Read(**/.env)", "Edit(**/.env)",
      "Read(**/*.key)", "Edit(**/*.key)",
      "Bash(sudo:*)"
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
tmux new -s rc
~/.local/bin/claude remote-control --name m5 --spawn worktree --capacity 3 --permission-mode default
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
ExecStart=/usr/bin/tmux new-session -d -s rc %h/.local/bin/claude remote-control --name m5 --spawn worktree --capacity 3 --permission-mode default
ExecStop=/usr/bin/tmux kill-session -t rc
Restart=always
RestartSec=30
[Install]
WantedBy=default.target
```

```sh
export XDG_RUNTIME_DIR=/run/user/$(id -u)   # needed after sudo -iu
tmux kill-session -t rc                      # stop the manual one
systemctl --user daemon-reload && systemctl --user enable --now claude-rc
tmux attach -t rc                            # should show "Connected"; Ctrl-b d
```

## Operation

- **Status:** `systemctl --user status claude-rc` and `tmux attach -t rc` as `claude-op`.
- **Stop:** `systemctl --user disable --now claude-rc`. Sessions go offline; nothing else changes.
- **Update:** Claude Code auto-updates under `~/.local`; restart the unit after a major update.
- **Re-login:** when the subscription login expires, run `claude auth login` as `claude-op`, then
  restart the unit.
- **Network loss:** server mode exits after roughly ten minutes offline; the unit restarts it.
- **Removal:** stop the unit, then `sudo loginctl disable-linger claude-op && sudo userdel -r claude-op`.

### Terminal type

Terminals such as Ghostty set `TERM=xterm-ghostty`, which the M5 has no terminfo for, so tmux
refuses with `missing or unsuitable terminal`. Use `export TERM=xterm-256color` in that shell, or
install the entry once from the client: `infocmp -x xterm-ghostty | ssh m5 -- tic -x -`.

## Acceptance (2026-12-03)

- The host appears as its own Remote Control environment.
- A project-thread session ran as `claude-op` in an isolated worktree.
- A read of the gateway env file was denied before execution.
- No GPU, service or container was touched during setup (an evaluation window was running).
