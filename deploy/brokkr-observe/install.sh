#!/usr/bin/env bash
# ADR-010 owner-attended installer for the least-privilege brokkr-observe SSH probe (INFER-676).
# Installs ONLY the forced-command probe binary, sshd Match drop-in, polkit no-linger rule, and
# cron/at deny entries. Never touches home-gateway, llama-swap, tailscaled, or agent units.
#
# Usage:
#   sudo bash deploy/brokkr-observe/install.sh preflight|install|verify|remove
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
SRC_PROBE="$SCRIPT_DIR/m5-brokkr-observe"

P="${M5_BROKKR_OBSERVE_PREFIX:-}"
SKIP_ROOT=0
if [[ -n "$P" ]]; then
  if [[ "${M5_BROKKR_OBSERVE_SKIP_ROOT_CHECK:-0}" != "1" ]]; then
    printf 'ERROR: %s\n' 'M5_BROKKR_OBSERVE_PREFIX is test-only and requires M5_BROKKR_OBSERVE_SKIP_ROOT_CHECK=1.' >&2
    exit 1
  fi
  SKIP_ROOT=1
fi

ACCOUNT="brokkr-observe"
INSTALL_BIN="$P/usr/local/libexec/m5-brokkr-observe"
AUTH_DIR="$P/etc/brokkr-observe"
AUTH_KEYS="$AUTH_DIR/authorized_keys"
SSH_DROPIN_DIR="$P/etc/ssh/sshd_config.d"
SSH_DROPIN="$SSH_DROPIN_DIR/75-brokkr-observe.conf"
POLKIT_DIR="$P/etc/polkit-1/rules.d"
POLKIT_RULE="$POLKIT_DIR/49-brokkr-observe-no-linger.rules"

LIVE_BIN="/usr/local/libexec/m5-brokkr-observe"
LIVE_AUTH_KEYS="/etc/brokkr-observe/authorized_keys"

usage() {
  printf '%s\n' \
    'Usage: install.sh preflight|install|verify|remove' \
    'Prerequisites for preflight/install/verify:' \
    '  - Tailscale SSH disabled (RunSSH: false)' \
    '  - locked brokkr-observe system account (no extra groups, no sudo, no linger, no subuid/subgid)' \
    '  - shell /bin/sh or /bin/dash (required by OpenSSH ForceCommand), home /nonexistent or root-owned non-writable dir' \
    '  - root-owned /etc/brokkr-observe (0755 or 0750) and authorized_keys (0644 or 0640) with restrict Ed25519 keys'
}

die() {
  printf 'ERROR: %s\n' "$1" >&2
  exit 1
}

atomic_replace() {
  python3 -I -c 'import os, sys; os.replace(sys.argv[1], sys.argv[2])' "$1" "$2"
}

file_meta() {
  python3 -I -c '
import os, stat, sys
p = sys.argv[1]
if not os.path.lexists(p):
    print("missing")
    sys.exit(0)
st = os.lstat(p)
if stat.S_ISLNK(st.st_mode):
    kind = "symlink"
elif stat.S_ISDIR(st.st_mode):
    kind = "dir"
elif stat.S_ISREG(st.st_mode):
    kind = "file"
else:
    kind = "other"
print(f"{kind}:{st.st_uid}:{st.st_gid}:{stat.S_IMODE(st.st_mode):04o}")
' "$1"
}

require_root() {
  if [[ "$SKIP_ROOT" != "1" && "${EUID:-$(id -u)}" != "0" ]]; then
    die "Must run as root (owner-attended per ADR-010)."
  fi
}

check_not_symlink() {
  local target="$1" meta
  meta="$(file_meta "$target")"
  if [[ "$meta" == symlink:* ]]; then
    die "Refusing symlink target: $target"
  fi
}

check_authorized_keys() {
  local auth_dir_meta auth_keys_meta acct_gid
  acct_gid="$(id -g "$ACCOUNT" 2>/dev/null)" || die "Cannot resolve GID for $ACCOUNT."

  auth_dir_meta="$(file_meta "$AUTH_DIR")"
  [[ "$auth_dir_meta" != "missing" ]] || die "Missing $AUTH_DIR (provision directory and authorized_keys first)."
  IFS=: read -r kind uid gid mode <<<"$auth_dir_meta"
  [[ "$kind" == "dir" ]] || die "$AUTH_DIR must be a real directory (not a symlink or file)."
  if [[ "$SKIP_ROOT" != "1" ]]; then
    [[ "$uid" == "0" ]] || die "$AUTH_DIR must be owned by root."
    if [[ "$mode" == "0755" ]]; then
      [[ "$gid" == "0" ]] || die "$AUTH_DIR mode 0755 must have group root."
    elif [[ "$mode" == "0750" ]]; then
      [[ "$gid" == "$acct_gid" ]] || die "$AUTH_DIR mode 0750 must have group $ACCOUNT so sshd can read authorized_keys."
    else
      die "$AUTH_DIR must have mode 0755 (root:root) or 0750 (root:$ACCOUNT) (got $mode)."
    fi
  else
    if [[ "$mode" == "0750" ]]; then
      [[ "$gid" == "$acct_gid" ]] || die "$AUTH_DIR mode 0750 must have group $ACCOUNT so sshd can read authorized_keys."
    elif [[ "$mode" != "0755" ]]; then
      die "$AUTH_DIR must have mode 0755 or 0750 (got $mode)."
    fi
  fi

  auth_keys_meta="$(file_meta "$AUTH_KEYS")"
  [[ "$auth_keys_meta" != "missing" ]] || die "Missing $AUTH_KEYS (provision authorized_keys first)."
  IFS=: read -r kind uid gid mode <<<"$auth_keys_meta"
  [[ "$kind" == "file" ]] || die "$AUTH_KEYS must be a regular file (not a symlink or directory)."
  if [[ "$SKIP_ROOT" != "1" ]]; then
    [[ "$uid" == "0" ]] || die "$AUTH_KEYS must be owned by root."
    if [[ "$mode" == "0644" ]]; then
      [[ "$gid" == "0" ]] || die "$AUTH_KEYS mode 0644 must have group root."
    elif [[ "$mode" == "0640" ]]; then
      [[ "$gid" == "$acct_gid" ]] || die "$AUTH_KEYS mode 0640 must have group $ACCOUNT so sshd can read authorized_keys."
    else
      die "$AUTH_KEYS must have mode 0644 (root:root) or 0640 (root:$ACCOUNT) (got $mode)."
    fi
  else
    if [[ "$mode" == "0640" ]]; then
      [[ "$gid" == "$acct_gid" ]] || die "$AUTH_KEYS mode 0640 must have group $ACCOUNT so sshd can read authorized_keys."
    elif [[ "$mode" != "0644" ]]; then
      die "$AUTH_KEYS must have mode 0644 or 0640 (got $mode)."
    fi
  fi

  python3 -I -c '
import re, sys

path = sys.argv[1]
allowed_types = {"ssh-ed25519", "sk-ssh-ed25519@openssh.com"}
forbidden_prefixes = ("command=", "environment=", "permitopen=", "permitlisten=", "tunnel=")
forbidden_exact = {"pty", "port-forwarding", "user-rc", "agent-forwarding", "x11-forwarding", "cert-authority"}
b64_re = re.compile(r"^[A-Za-z0-9+/=]+$")

def split_tokens(line):
    tokens = []
    cur = []
    in_quote = False
    escaped = False
    for ch in line:
        if escaped:
            cur.append(ch)
            escaped = False
        elif ch == "\\" and in_quote:
            cur.append(ch)
            escaped = True
        elif ch == "\"":
            in_quote = not in_quote
            cur.append(ch)
        elif ch in (" ", "\t") and not in_quote:
            if cur:
                tokens.append("".join(cur))
                cur = []
        else:
            cur.append(ch)
    if in_quote:
        raise ValueError("unterminated quote in authorized_keys line")
    if cur:
        tokens.append("".join(cur))
    return tokens

def split_options(opt_str):
    opts = []
    cur = []
    in_quote = False
    escaped = False
    for ch in opt_str:
        if escaped:
            cur.append(ch)
            escaped = False
        elif ch == "\\" and in_quote:
            cur.append(ch)
            escaped = True
        elif ch == "\"":
            in_quote = not in_quote
            cur.append(ch)
        elif ch == "," and not in_quote:
            opts.append("".join(cur))
            cur = []
        else:
            cur.append(ch)
    if in_quote:
        raise ValueError("unterminated quote in authorized_keys options")
    opts.append("".join(cur))
    return opts

count = 0
with open(path, "r", encoding="utf-8") as f:
    for lineno, raw in enumerate(f, 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        try:
            toks = split_tokens(line)
        except ValueError as exc:
            sys.exit(f"authorized_keys line {lineno}: {exc}")
        if len(toks) < 3:
            sys.exit(f"authorized_keys line {lineno}: missing required restrict option or key fields")
        opt_str, key_type, key_b64 = toks[0], toks[1], toks[2]
        if opt_str in allowed_types:
            sys.exit(f"authorized_keys line {lineno}: missing required restrict option")
        try:
            opts = split_options(opt_str)
        except ValueError as exc:
            sys.exit(f"authorized_keys line {lineno}: {exc}")
        has_restrict = False
        for opt in opts:
            low = opt.lower()
            if low == "restrict":
                has_restrict = True
            if low in forbidden_exact:
                sys.exit(f"authorized_keys line {lineno}: forbidden option {low}")
            for bad in forbidden_prefixes:
                if low.startswith(bad):
                    sys.exit(f"authorized_keys line {lineno}: forbidden option {bad[:-1]}")
        if not has_restrict:
            sys.exit(f"authorized_keys line {lineno}: missing required restrict option")
        if key_type not in allowed_types:
            sys.exit(f"authorized_keys line {lineno}: key type must be ssh-ed25519 or sk-ssh-ed25519@openssh.com")
        if not b64_re.match(key_b64):
            sys.exit(f"authorized_keys line {lineno}: invalid base64 key payload")
        count += 1

if count == 0:
    sys.exit("authorized_keys contains no valid key entries")
' "$AUTH_KEYS" || die "authorized_keys validation failed."
}

check_preconditions() {
  local uid groups passwd_line home shell pw_status sudo_out
  uid="$(id -u "$ACCOUNT" 2>/dev/null)" || die "Account $ACCOUNT does not exist."
  [[ "$uid" =~ ^[0-9]+$ && "$uid" != "0" ]] || die "Account $ACCOUNT must have a non-zero numeric UID."

  groups="$(id -Gn "$ACCOUNT" 2>/dev/null)" || die "Cannot inspect groups for $ACCOUNT."
  [[ "$groups" == "$ACCOUNT" ]] || die "Account $ACCOUNT must belong only to group $ACCOUNT (got: $groups)."

  passwd_line="$(getent passwd "$ACCOUNT" 2>/dev/null)" || die "Cannot read passwd entry for $ACCOUNT."
  home="$(cut -d: -f6 <<<"$passwd_line")"
  shell="$(cut -d: -f7 <<<"$passwd_line")"
  [[ "$shell" == "/bin/sh" || "$shell" == "/bin/dash" ]] \
    || die "Account $ACCOUNT shell must be /bin/sh or /bin/dash for OpenSSH ForceCommand (got: $shell)."

  if [[ "$home" != "/nonexistent" ]]; then
    local home_meta
    home_meta="$(file_meta "$P$home")"
    [[ "$home_meta" != "missing" ]] || die "Account $ACCOUNT home $home must be /nonexistent or an existing root-owned non-writable directory."
    IFS=: read -r hkind huid _hgid hmode <<<"$home_meta"
    [[ "$hkind" == "dir" ]] || die "Account $ACCOUNT home $home must be a directory (not a symlink)."
    if [[ "$SKIP_ROOT" != "1" ]]; then
      [[ "$huid" == "0" ]] || die "Account $ACCOUNT home $home must be root-owned."
    fi
    [[ "$hmode" == "0755" || "$hmode" == "0750" || "$hmode" == "0555" || "$hmode" == "0550" ]] \
      || die "Account $ACCOUNT home $home must not be writable by $ACCOUNT or world (got mode $hmode)."
  fi

  pw_status="$(passwd -S "$ACCOUNT" 2>/dev/null || true)"
  if [[ -n "$pw_status" ]]; then
    local st_code
    st_code="$(awk '{print $2}' <<<"$pw_status")"
    [[ "$st_code" == "L" || "$st_code" == "LK" ]] || die "Account $ACCOUNT password must be locked (got status: $st_code)."
  else
    local shadow_file="$P/etc/shadow"
    if [[ -r "$shadow_file" ]]; then
      local sh_hash
      sh_hash="$(awk -F: -v u="$ACCOUNT" '$1 == u {print $2}' "$shadow_file")"
      [[ "$sh_hash" == "!"* || "$sh_hash" == "*"* ]] || die "Account $ACCOUNT shadow entry is not locked."
    else
      die "Cannot verify that account $ACCOUNT password is locked."
    fi
  fi

  sudo_out="$(sudo -n -l -U "$ACCOUNT" 2>&1 || true)"
  grep -q 'is not allowed to run sudo' <<<"$sudo_out" || die "Account $ACCOUNT must not have sudo privileges."

  [[ ! -e "$P/var/lib/systemd/linger/$ACCOUNT" && ! -L "$P/var/lib/systemd/linger/$ACCOUNT" ]] \
    || die "Account $ACCOUNT must not have linger enabled."
  [[ ! -e "$P/var/spool/cron/crontabs/$ACCOUNT" && ! -L "$P/var/spool/cron/crontabs/$ACCOUNT" ]] \
    || die "Account $ACCOUNT must not have a crontab."

  local subf
  for subf in "$P/etc/subuid" "$P/etc/subgid"; do
    if [[ -e "$subf" ]]; then
      if grep -Eq "^($ACCOUNT|$uid):" "$subf"; then
        die "Account $ACCOUNT must not have subordinate IDs in $subf."
      fi
    fi
  done

  if [[ -e "$P/etc/cron.allow" ]]; then
    ! grep -qx "$ACCOUNT" "$P/etc/cron.allow" || die "Account $ACCOUNT must not be listed in cron.allow."
  fi
  if [[ -e "$P/etc/at.allow" ]]; then
    ! grep -qx "$ACCOUNT" "$P/etc/at.allow" || die "Account $ACCOUNT must not be listed in at.allow."
  fi

  check_tailscale_ssh
  check_authorized_keys
}

check_tailscale_ssh() {
  if command -v tailscale >/dev/null 2>&1; then
    local prefs
    prefs="$(tailscale debug prefs 2>/dev/null)" || die "Cannot read tailscale debug prefs to confirm Tailscale SSH is disabled."
    python3 -I -c '
import json, sys
data = json.load(sys.stdin)
if not isinstance(data, dict) or data.get("RunSSH") is not False:
    sys.exit(1)
' <<<"$prefs" || die "Tailscale SSH (RunSSH) must be disabled before installing brokkr-observe (it would bypass OpenSSH ForceCommand)."
  elif command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet tailscaled.service; then
    die "tailscaled.service is active but tailscale CLI is missing; cannot verify RunSSH is disabled."
  fi
}

validate_sshd() {
  sshd -t || return 1
  sshd -T -C "user=$ACCOUNT,host=localhost,addr=127.0.0.1" | python3 -I -c '
import sys
expected = {
    "authorizedkeysfile": "/etc/brokkr-observe/authorized_keys",
    "authorizedkeyscommand": "none",
    "authorizedprincipalsfile": "none",
    "authorizedprincipalscommand": "none",
    "trustedusercakeys": "none",
    "hostbasedauthentication": "no",
    "authenticationmethods": "publickey",
    "passwordauthentication": "no",
    "kbdinteractiveauthentication": "no",
    "permittty": "no",
    "permituserrc": "no",
    "allowtcpforwarding": "no",
    "allowstreamlocalforwarding": "no",
    "allowagentforwarding": "no",
    "x11forwarding": "no",
    "permittunnel": "no",
    "gatewayports": "no",
    "forcecommand": "/usr/local/libexec/m5-brokkr-observe --ssh-force-command",
}
actual = {}
for line in sys.stdin:
    line = line.strip()
    if " " in line:
        k, v = line.split(" ", 1)
        actual[k.lower()] = v
for k, want in expected.items():
    got = actual.get(k)
    if got != want:
        sys.exit(f"sshd -T mismatch for {k}: got {got!r}, want {want!r}")
'
}

reload_sshd() {
  if systemctl is-active --quiet ssh.service; then
    systemctl reload ssh.service
  elif systemctl is-active --quiet sshd.service; then
    systemctl reload sshd.service
  else
    die "Neither ssh.service nor sshd.service is active."
  fi
}

smoke_verify() {
  local probe_cmd="$LIVE_BIN"
  if [[ -n "$P" ]]; then
    probe_cmd="$INSTALL_BIN"
  fi
  local out rc
  out="$(runuser -u "$ACCOUNT" -- env -i SSH_ORIGINAL_COMMAND=true "$probe_cmd" --ssh-force-command)" \
    || die "Smoke check 'true' failed."
  [[ -z "$out" ]] || die "Smoke check 'true' produced unexpected stdout."

  out="$(runuser -u "$ACCOUNT" -- env -i SSH_ORIGINAL_COMMAND=os-probe "$probe_cmd" --ssh-force-command)" \
    || die "Smoke check 'os-probe' failed."
  grep -q '^REBOOT=' <<<"$out" || die "Smoke check 'os-probe' missing REBOOT=."
  grep -q '^KERNEL=' <<<"$out" || die "Smoke check 'os-probe' missing KERNEL=."
  grep -q '^GUARDED_REBOOT=' <<<"$out" || die "Smoke check 'os-probe' missing GUARDED_REBOOT=."
  grep -q '^FW_MECH=' <<<"$out" || die "Smoke check 'os-probe' missing FW_MECH=."

  set +e
  runuser -u "$ACCOUNT" -- env -i SSH_ORIGINAL_COMMAND=id "$probe_cmd" --ssh-force-command >/dev/null 2>&1
  rc=$?
  set -e
  [[ "$rc" != "0" ]] || die "Smoke check 'id' unexpectedly succeeded."
}

ensure_deny_entry() {
  local deny_file="$1"
  check_not_symlink "$deny_file"
  mkdir -p "$(dirname "$deny_file")"
  if [[ ! -e "$deny_file" ]]; then
    touch "$deny_file"
    chmod 0644 "$deny_file"
  fi
  if ! grep -qx "$ACCOUNT" "$deny_file"; then
    if [[ -s "$deny_file" ]]; then
      python3 -I -c '
import sys
with open(sys.argv[1], "rb+") as f:
    f.seek(-1, 2)
    if f.read(1) != b"\n":
        f.write(b"\n")
' "$deny_file"
    fi
    printf '%s\n' "$ACCOUNT" >> "$deny_file"
  fi
}

remove_deny_entry() {
  local deny_file="$1"
  [[ -e "$deny_file" && ! -L "$deny_file" ]] || return 0
  local tmp="${deny_file}.brokkr-observe.tmp"
  cp -a -- "$deny_file" "$tmp"
  grep -vx "$ACCOUNT" "$deny_file" > "$tmp" || true
  atomic_replace "$tmp" "$deny_file"
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

cmd_preflight() {
  require_root
  check_preconditions
  printf 'PASS: brokkr-observe preflight checks succeeded; no changes made.\n'
}

cmd_verify() {
  require_root
  check_preconditions
  check_not_symlink "$INSTALL_BIN"
  check_not_symlink "$SSH_DROPIN"
  check_not_symlink "$POLKIT_RULE"

  [[ -f "$INSTALL_BIN" && -x "$INSTALL_BIN" ]] || die "Missing executable $INSTALL_BIN."
  [[ -f "$SSH_DROPIN" ]] || die "Missing $SSH_DROPIN."
  [[ -f "$POLKIT_RULE" ]] || die "Missing $POLKIT_RULE."

  local src_sum dst_sum
  src_sum="$(sha256_of "$SRC_PROBE")"
  dst_sum="$(sha256_of "$INSTALL_BIN")"
  [[ "$src_sum" == "$dst_sum" ]] || die "Installed probe sha256 mismatch ($dst_sum != $src_sum)."

  validate_sshd || die "sshd policy verification failed."
  smoke_verify
  printf 'PASS: brokkr-observe verify succeeded.\n'
}

cmd_install() {
  require_root
  check_preconditions
  check_not_symlink "$INSTALL_BIN"
  check_not_symlink "$SSH_DROPIN"
  check_not_symlink "$POLKIT_RULE"

  [[ -f "$SRC_PROBE" && ! -L "$SRC_PROBE" ]] || die "Missing source probe $SRC_PROBE."

  mkdir -p "$(dirname "$INSTALL_BIN")" "$SSH_DROPIN_DIR" "$POLKIT_DIR"

  local tmp_bin="${INSTALL_BIN}.new.$$"
  cp "$SRC_PROBE" "$tmp_bin"
  chmod 0755 "$tmp_bin"
  if [[ "$SKIP_ROOT" != "1" ]]; then
    chown root:root "$tmp_bin"
  fi
  atomic_replace "$tmp_bin" "$INSTALL_BIN"

  local tmp_polkit="${POLKIT_RULE}.new.$$"
  cat > "$tmp_polkit" <<'POLKIT'
// INFER-676: prevent brokkr-observe from enabling systemd linger for itself.
polkit.addRule(function(action, subject) {
    if (action.id == "org.freedesktop.login1.set-self-linger" &&
        subject.user == "brokkr-observe") {
        return polkit.Result.NO;
    }
});
POLKIT
  chmod 0644 "$tmp_polkit"
  if [[ "$SKIP_ROOT" != "1" ]]; then
    chown root:root "$tmp_polkit"
  fi
  atomic_replace "$tmp_polkit" "$POLKIT_RULE"

  if [[ ! -e "$P/etc/cron.allow" ]]; then
    ensure_deny_entry "$P/etc/cron.deny"
  fi
  if [[ -e "$P/etc/at.deny" && ! -e "$P/etc/at.allow" ]]; then
    ensure_deny_entry "$P/etc/at.deny"
  fi

  local had_prior=0 prior_copy=""
  if [[ -f "$SSH_DROPIN" ]]; then
    had_prior=1
    prior_copy="$(mktemp)"
    cp -a -- "$SSH_DROPIN" "$prior_copy"
  fi

  restore_dropin() {
    if [[ "$had_prior" == "1" ]]; then
      cp -a -- "$prior_copy" "$SSH_DROPIN"
    else
      rm -f -- "$SSH_DROPIN"
    fi
    sshd -t || printf 'ERROR: sshd config still invalid after rollback; fix before reloading sshd.\n' >&2
  }

  local tmp_ssh="${SSH_DROPIN}.new.$$"
  cat > "$tmp_ssh" <<'SSH'
Match User brokkr-observe
    AuthorizedKeysFile /etc/brokkr-observe/authorized_keys
    AuthorizedKeysCommand none
    AuthorizedPrincipalsFile none
    AuthorizedPrincipalsCommand none
    TrustedUserCAKeys none
    HostbasedAuthentication no
    AuthenticationMethods publickey
    PasswordAuthentication no
    KbdInteractiveAuthentication no
    PermitTTY no
    PermitUserRC no
    AllowTcpForwarding no
    AllowStreamLocalForwarding no
    AllowAgentForwarding no
    X11Forwarding no
    PermitTunnel no
    GatewayPorts no
    ForceCommand /usr/local/libexec/m5-brokkr-observe --ssh-force-command
Match all
SSH
  chmod 0644 "$tmp_ssh"
  if [[ "$SKIP_ROOT" != "1" ]]; then
    chown root:root "$tmp_ssh"
  fi
  atomic_replace "$tmp_ssh" "$SSH_DROPIN"

  if ! validate_sshd; then
    restore_dropin
    [[ -z "$prior_copy" ]] || rm -f -- "$prior_copy"
    die "OpenSSH validation failed; previous drop-in restored and sshd was not reloaded."
  fi
  [[ -z "$prior_copy" ]] || rm -f -- "$prior_copy"

  reload_sshd
  smoke_verify
  printf 'PASS: brokkr-observe installed and verified.\n'
}

cmd_remove() {
  require_root
  check_not_symlink "$SSH_DROPIN"
  check_not_symlink "$INSTALL_BIN"
  check_not_symlink "$POLKIT_RULE"

  if [[ -f "$SSH_DROPIN" ]]; then
    rm -f -- "$SSH_DROPIN"
    sshd -t || die "sshd config invalid after removing $SSH_DROPIN; sshd was not reloaded."
    if systemctl is-active --quiet ssh.service; then
      systemctl reload ssh.service
    elif systemctl is-active --quiet sshd.service; then
      systemctl reload sshd.service
    fi
  fi

  rm -f -- "$INSTALL_BIN" "$POLKIT_RULE"
  remove_deny_entry "$P/etc/cron.deny"
  remove_deny_entry "$P/etc/at.deny"
  printf 'PASS: brokkr-observe removed. /etc/brokkr-observe/authorized_keys and account %s were preserved.\n' "$ACCOUNT"
}

case "${1:-}" in
  --help|-h)
    usage
    exit 0
    ;;
  preflight)
    cmd_preflight
    ;;
  install)
    cmd_install
    ;;
  verify)
    cmd_verify
    ;;
  remove)
    cmd_remove
    ;;
  *)
    usage >&2
    exit 2
    ;;
esac
