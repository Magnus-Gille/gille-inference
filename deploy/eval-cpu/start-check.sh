#!/bin/bash
# Decides whether a CPU eval sidecar may load its model now (INFER-803). Runs as root, as
# ExecCondition= of gille-eval-cpu@<id>; a non-zero exit skips the start without failing the unit.
# install.sh puts a root-owned copy at /opt/gille-inference/eval-cpu/start-check.
#
# There are two ways in. install.sh add runs inside the exclusive window and leaves a permit that
# ends with that window. Every other start is treated as a boot start, and is refused unless the
# gateway is not running yet, the instance is attested and the host has enough free memory. So
# starting multi-user.target by hand never loads a stopped model beside a live gateway.
set -euo pipefail
PERMITS=/run/gille-eval-cpu-permits
ETC=/etc/gille-inference/eval-cpu
ATT=/etc/gille-inference/attestations
MEMINFO=/proc/meminfo
# Kept free for the host and the gateway, beside MemoryMax= of the unit for every installed
# instance: they start side by side at boot, so each check counts all of them.
HOST_GIB=10
INSTANCE_GIB=6

id=${1:?id}
no() { echo "eval-cpu: $id not started: $*" >&2; exit 1; }

if [[ -e $PERMITS/$id ]]; then
  until=$(cat "$PERMITS/$id")
  [[ $until =~ ^[0-9]{13}$ ]] && (( $(date +%s%3N) < until )) && exit 0
fi
gateway=$(systemctl show -p ActiveState --value home-gateway.service) || no "the gateway's state is unknown"
[[ $gateway == inactive || $gateway == failed ]] || no "the gateway is ${gateway:-in an unknown state}; run install.sh add in a maintenance window"
[[ -s $ATT/$id.json ]] || no "no attestation"
shopt -s nullglob
instances=("$ETC"/*.env)
need=$(( HOST_GIB + INSTANCE_GIB * ${#instances[@]} ))
free=$(awk '$1=="MemAvailable:"{a=$2} $1=="CmaFree:"{c=$2} END{print int((a-c)/1048576)}' "$MEMINFO")
(( free >= need )) || no "only $free GiB usable memory free (< $need)"
