#!/bin/bash
# Fixed helper steps of a krutrok render job (INFER-562). Runs as krutrok-job inside the same
# sandbox as the job's own steps, never as root. ROOT is the job's cache directory as the sandbox
# sees it: ROOT/home (HOME), ROOT/persist (paths kept between jobs), ROOT/work/{src,out}.
#
#   sandbox.sh prep ROOT TEMPLATES NAME   empty work/, unpack the source tar from stdin into
#                                         work/src, link the export templates as NAME
#   sandbox.sh patch ROOT                 git apply the patch on stdin inside work/src
#   sandbox.sh restore ROOT LIST          move the persisted paths named in LIST into work/src
#   sandbox.sh package ROOT LIST MAX      move the paths in LIST back to persist/, then write a tar
#                                         of work/out to stdout (exit 3 if over MAX entries)
#   sandbox.sh clean ROOT                 remove work/
#   sandbox.sh probe ROOT BIN STATE       self-test: print LEAK/TOOL lines for anything the sandbox
#                                         should not allow or a tool that does not start
set -euo pipefail
export LC_ALL=C GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_CEILING_DIRECTORIES=/
cmd=$1 root=$2
case $cmd in
prep)
  rm -rf "$root/work"
  mkdir -p "$root/work/src" "$root/work/out" "$root/home" "$root/persist"
  # Not GNU tar -x: tar 1.35 opens parent directories with openat2, and RestrictSUIDSGID=yes makes
  # systemd answer openat2 with ENOSYS (it cannot inspect the mode inside struct open_how), which
  # tar does not fall back from: every entry below the top level fails. Python's tarfile uses plain
  # openat. The "tar" filter refuses members outside the destination, strips setuid/setgid/sticky and
  # group/other write bits, and an unprivileged process does not chown. The stream is read to EOF so
  # the producer (git archive | head) never gets SIGPIPE after tarfile stops at the end marker.
  /usr/bin/python3 -I -c 'import sys, tarfile; tarfile.open(fileobj=sys.stdin.buffer, mode="r|").extractall(sys.argv[1], filter="tar")
while sys.stdin.buffer.read(1 << 20): pass' "$root/work/src"
  t="$root/home/.local/share/godot/export_templates"
  mkdir -p "$t"
  rm -rf "${t:?}/$4"
  ln -s "$3" "$t/$4"
  ;;
patch)
  cd "$root/work/src"
  git apply --whitespace=nowarn -
  ;;
restore)
  while IFS= read -r p; do
    [ -e "$root/persist/$p" ] || [ -L "$root/persist/$p" ] || continue
    rm -rf "${root:?}/work/src/$p"
    mkdir -p "$(dirname "$root/work/src/$p")"
    # A copy: the saved generation stays until package replaces it, so a stopped job keeps it.
    cp -a --reflink=auto "$root/persist/$p" "$root/work/src/$p"
  done <"$3"
  ;;
package)
  while IFS= read -r p; do
    rm -rf "${root:?}/persist/$p"
    if [ -e "$root/work/src/$p" ] || [ -L "$root/work/src/$p" ]; then
      mkdir -p "$(dirname "$root/persist/$p")"
      mv "$root/work/src/$p" "$root/persist/$p"
    fi
  done <"$3"
  [ -d "$root/work/out" ] && [ ! -L "$root/work/out" ] || { echo "out/ is not a directory" >&2; exit 3; }
  n=$(find "$root/work/out" | wc -l)
  [ "$n" -le "$4" ] || { echo "the output has $n entries, more than $4" >&2; exit 3; }
  tar -C "$root/work/out" -cf - .
  ;;
clean)
  rm -rf "${root:?}/work"
  ;;
probe)
  bin=$3 state=$4
  export HOME=$root/home TMPDIR=/tmp PATH=$bin:/usr/bin:/bin
  mkdir -p "$HOME"
  /usr/bin/python3 -I -c '
import socket
for fam, kind in ((socket.AF_INET, socket.SOCK_STREAM), (socket.AF_INET6, socket.SOCK_STREAM),
                  (socket.AF_NETLINK, socket.SOCK_RAW), (socket.AF_PACKET, socket.SOCK_RAW)):
    try:
        socket.socket(fam, kind).close()
        print("LEAK socket family", fam.name)
    except OSError:
        pass
'
  for d in /dev/dri /dev/kfd /dev/nvidia0 /dev/nvidiactl /dev/mem; do [ ! -e "$d" ] || echo "LEAK device $d"; done
  [ -z "$(ls -A /home /root 2>/dev/null)" ] || echo "LEAK home directories are visible"
  # Hidden or unreadable: the runner's state (other caches, mirror, queue, results), the deploy
  # key, and host paths that hold configuration, logs or models.
  for d in "$state" /etc/krutrok-render/mirror /var/log /var/lib /etc/ssh /etc/systemd /boot /srv /opt/llama.cpp; do
    [ -z "$(ls -A "$d" 2>/dev/null)" ] || echo "LEAK $d is readable"
  done
  for f in /usr/local/krutrok-probe /etc/krutrok-probe /var/krutrok-probe "$bin/krutrok-probe"; do
    ! touch "$f" 2>/dev/null || { rm -f "$f"; echo "LEAK $f is writable"; }
  done
  [ -w "$root" ] || echo "TOOL the cache is not writable"
  : >"/dev/shm/krutrok-probe-$$" || echo "TOOL /dev/shm is not writable"
  # Permission denials below are expected; only what can be listed matters.
  s=$({ find / \( -path /proc -o -path /sys \) -prune -o -type s -print 2>/dev/null || true; } | head -n 5 || true)
  [ -z "$s" ] || echo "LEAK sockets are visible: $(tr '\n' ' ' <<<"$s")"
  "$bin/godot" --headless --version >/dev/null 2>&1 || echo "TOOL godot does not start"
  "$bin/python3" -c 'import bpy, numpy, scipy, PIL' >/dev/null 2>&1 || echo "TOOL python3 cannot import bpy, numpy, scipy and PIL"
  ffmpeg -version >/dev/null 2>&1 || echo "TOOL ffmpeg does not start"
  xvfb-run -a /bin/true >/dev/null 2>&1 || echo "TOOL xvfb-run does not start"
  echo probe-done
  ;;
*) echo "usage: see the header" >&2; exit 2 ;;
esac
