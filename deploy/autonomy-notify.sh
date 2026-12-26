#!/usr/bin/env bash
# TEMPLATE, not the installed hook: @@REMOTE_DIR@@ is replaced by deploy-gateway.sh with the
# verified live WorkingDirectory. Secrets remain in that tree's box-local .env and are never
# rendered into this file.
#
# AUTONOMY_NOTIFY_CMD passes a content-blind summary JSON on stdin. Preserve the already-live
# gi#49 behavior: cap the forwarded summary, prefix it for the owner, and send it to Ratatoskr's
# authenticated tailnet-only owner notification endpoint.
set -euo pipefail

# System service migrations keep this secret file outside the owner home. When
# GILLE_AUTONOMY_ENV_FILE is unset, prefer @@REMOTE_DIR@@/.env for legacy deploys
# and fall back to /etc/gille-inference/gateway/gateway.env (INFER-618).
if [ -n "${GILLE_AUTONOMY_ENV_FILE:-}" ]; then
  ENV_FILE="$GILLE_AUTONOMY_ENV_FILE"
elif [ -r "@@REMOTE_DIR@@/.env" ]; then
  ENV_FILE="@@REMOTE_DIR@@/.env"
elif [ -r "/etc/gille-inference/gateway/gateway.env" ]; then
  ENV_FILE="/etc/gille-inference/gateway/gateway.env"
else
  echo "autonomy-notify: no readable env file (tried @@REMOTE_DIR@@/.env and /etc/gille-inference/gateway/gateway.env)" >&2
  exit 1
fi
if [ ! -r "$ENV_FILE" ]; then
  echo "autonomy-notify: env file is not readable: $ENV_FILE" >&2
  exit 1
fi
key=$(grep "^RATATOSKR_SEND_API_KEY=" "$ENV_FILE" | cut -d= -f2-)
chat=$(grep "^RATATOSKR_OWNER_CHAT_ID=" "$ENV_FILE" | cut -d= -f2-)
payload=$(head -c 3000)
text="AUTONOMY[gille]: $payload"

# The bearer key never enters a process argv (/proc/*/cmdline is readable by other local users,
# INFER-543): the bash builtin printf feeds it to curl through a process-substitution file
# descriptor, read with `-H @file`.
# --fail: a rejected send (a rotated key answers 401) must fail this hook, so the tick logs it
# instead of counting the message as delivered (INFER-618).
jq -n --arg t "$text" --argjson c "$chat" "{chat_id:\$c,text:\$t}" |
  curl -sS --fail -m 10 -X POST \
    -H @<(printf 'Authorization: Bearer %s\n' "$key") \
    -H "content-type: application/json" \
    --data-binary @- \
    http://huginmunin:3034/api/send
