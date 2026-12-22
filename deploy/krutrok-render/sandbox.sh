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
#   sandbox.sh gpuprobe ROOT BIN MIB      GPU probe (INFER-633): only the render node is visible, fresh
#                                         GPU memory reads as zeros (gpu-residue.py), and Godot renders
#                                         through RADV; prints GPU/RESIDUE/LEAK/TOOL lines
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
gpuprobe)
  bin=$3  # $4: the installed GPU_JOB_MAX_MIB, which sizes the residue test
  export HOME=$root/home TMPDIR=/tmp PATH=$bin:/usr/bin:/bin
  mkdir -p "$HOME" "$root/work/gpuprobe"
  p=$root/work/gpuprobe
  # Exactly one entry in /dev/dri, the render node: no card* (display, KMS) and no /dev/kfd (ROCm).
  for d in /dev/kfd /dev/mem; do [ ! -e "$d" ] || echo "LEAK device $d"; done
  dri=$({ ls -A /dev/dri 2>/dev/null || true; } | tr '\n' ' ')
  [[ $dri =~ ^renderD[0-9]+\ $ ]] || echo "LEAK /dev/dri holds more than one render node: ${dri:-nothing}"
  # Residue (INFER-633, gpu-residue.py): right after the gateway's model unload, freshly allocated
  # GPU memory must read as zeros; then a marker written and freed must not come back, in the same
  # process or the next. A smoke test that samples freed memory, not a proof (see the script). Run
  # before Godot touches the GPU, sized from the installed GPU_JOB_MAX_MIB (three quarters of it,
  # less 512 MiB for accounting slack), within one 60 s budget, stopping at the first failure.
  budget=$(( ${4:-0} * 3 / 4 - 512 ))
  vram=$(( budget / 8 < 384 ? budget / 8 : 384 ))
  gtt=$(( budget - vram ))
  res=$(dirname "$0")/gpu-residue.py rend=$(( $(date +%s) + 60 )) residue_leak=0 residue_skip=""
  if [ "$gtt" -lt 1024 ]; then
    echo "TOOL the GPU budget (GPU_JOB_MAX_MIB=${4:-unset}) leaves too little for the residue test"
  else
    clean=0
    for op in scan write scan; do
      r=0 left=$(( rend - $(date +%s) ))
      [ "$left" -gt 0 ] || { echo "TOOL the residue test ran out of time before its $op"; break; }
      # The helper writes its verdict lines straight to this stream (a LEAK is out the moment it is
      # found, with no relay that a stop could cut) and the same lines to a capture file, which
      # is what is checked here; its other output (stderr) goes to a file for LOG lines.
      : >"$p/residue.out"
      timeout -k 5 "$left" /usr/bin/python3 -I -u "$res" "$op" "$vram" "$gtt" "$p/residue.out" 2>"$p/residue.err" || r=$?
      head -c 4096 "$p/residue.err" | tr -cd '[:print:]\n' | cut -c1-200 | head -n 5 | sed 's/^/LOG residue: /' || true
      o=$(head -c 65536 "$p/residue.out")
      if grep -q '^LEAK ' <<<"$o"; then residue_leak=1; residue_skip="hit"; break; fi
      if [ "$r" != 0 ]; then echo "TOOL the residue $op exited with $r"; residue_skip="error"; break; fi
      grep -q '^\(TOOL\|INCONCLUSIVE\) ' <<<"$o" && break
      for d in vram gtt; do
        grep -Eq "^RESIDUE $d $op mib=[1-9][0-9]* resident=[1-9][0-9]* marked=[0-9]+ nonzero=0 marker=0 control=ok errors=[0-9]+\$" <<<"$o" \
          || { echo "TOOL the residue $op gave no clean $d result"; break 2; }
      done
      clean=$((clean + 1))
    done
    # The positive verdict, which the dispatcher requires for a pass: all three phases clean in
    # both domains. A lost or garbled line can only make the probe fail or stay inconclusive.
    [ "$clean" != 3 ] || echo "RESIDUE-OK vram=${vram}MiB gtt=${gtt}MiB"
  fi
  # A residue hit or non-zero helper exit is the result: Godot does not run after it, so nothing
  # can turn it into a timeout or mask the failure.
  if [ "$residue_leak" = 1 ]; then
    echo "TOOL godot skipped after the residue hit"
  elif [ "$residue_skip" = error ]; then
    echo "TOOL godot skipped after the residue test failed"
  else
    # A main scene is required. Without one Godot raises an alert, and where zenity, kdialog or
    # xmessage is installed that alert is a dialog on the Xvfb display that nobody closes, so Godot
    # waits until the timeout. That is the likely cause of the 2026-12-20 window's rc 124 (reproduced
    # with a zenity stand-in; the live run kept no output, so it is not confirmed on the M5).
    # The scene proves a frame: after a few frames main.gd reads the viewport back and prints
    # PROBE-FRAME-OK only if the centre pixel has the clear colour (magenta), then quits.
    p=$root/work/gpuprobe
    printf '%s\n' 'config_version=5' '' '[application]' 'config/name="gpuprobe"' 'run/main_scene="res://main.tscn"' \
      '' '[rendering]' 'environment/defaults/default_clear_color=Color(1, 0, 1, 1)' >"$p/project.godot"
    printf '%s\n' '[gd_scene load_steps=2 format=3]' '' '[ext_resource type="Script" path="res://main.gd" id="1"]' '' \
      '[node name="Main" type="Node3D"]' 'script = ExtResource("1")' '' '[node name="Camera" type="Camera3D" parent="."]' >"$p/main.tscn"
    printf '%s\n' 'extends Node3D' 'var frames := 0' 'func _process(_delta):' '\tframes += 1' '\tif frames < 5:' '\t\treturn' \
      '\tvar img := get_viewport().get_texture().get_image()' '\tvar c := img.get_pixel(img.get_width() / 2, img.get_height() / 2)' \
      '\tif c.r > 0.9 and c.g < 0.1 and c.b > 0.9:' '\t\tprint("PROBE-FRAME-OK %dx%d" % [img.get_width(), img.get_height()])' \
      '\telse:' '\t\tprint("PROBE-FRAME-BAD ", c)' '\tget_tree().quit()' | sed 's/\\t/\t/g' >"$p/main.gd"
    rc=0
    # Output goes to files, not pipes, so a helper that outlives Godot (an alert dialog, Xvfb) cannot
    # hold a reader open. Everything runs in its own session and process group, which is killed
    # afterwards. The evidence is read from the whole log; only the diagnostic LOG lines are a tail.
    # No ulimit -f: it also applies to Mesa's and Godot's cache files. Off the M5, Godot on Vulkan
    # (lavapipe) died of it with SIGXFSZ, and ran with it removed; it is the likely cause of the
    # SIGBUS in the 2026-12-20 afternoon window, not confirmed on the M5. Enforce an explicit byte
    # budget on godot.log and xvfb.log by polling their sizes instead.
    setsid bash -c 'exec timeout -k 5 60 xvfb-run -a -e "$1/xvfb.log" "$2/godot" --path "$1" \
      --rendering-driver vulkan --audio-driver Dummy --quit-after 600 >"$1/godot.log" 2>&1' gpuprobe "$p" "$bin" </dev/null &
    sid=$!
    log_cap=16777216 log_over=0
    file_bytes() { stat -c%s "$1" 2>/dev/null || stat -f%z "$1" 2>/dev/null || echo 0; }
    while kill -0 "$sid" 2>/dev/null; do
      gbytes=$(file_bytes "$p/godot.log")
      xbytes=$(file_bytes "$p/xvfb.log")
      if [ "$gbytes" -gt "$log_cap" ] || [ "$xbytes" -gt "$log_cap" ]; then
        log_over=1
        kill -KILL -- "-$sid" 2>/dev/null || true
        break
      fi
      sleep 0.2
    done
    wait "$sid" || rc=$?
    kill -KILL -- "-$sid" 2>/dev/null || true
    clean() { tr -cd '[:print:]\n' | cut -c1-200; }
    dev=$(grep -a -m1 'Using Device' "$p/godot.log" 2>/dev/null | clean || true)
    frame=0
    grep -a -q '^PROBE-FRAME-OK [0-9]*x[0-9]*$' "$p/godot.log" 2>/dev/null && frame=1
    # Rendering must also finish: a crash or timeout after the device line fails the probe, and so
    # does a run without a read-back frame or an overflowing log.
    if [ "$log_over" = 1 ]; then echo "TOOL godot probe log exceeded $((log_cap / 1048576)) MiB"
    elif [ "$rc" != 0 ]; then echo "TOOL godot exited with $rc"
    elif [[ $dev != *RADV* ]]; then echo "TOOL godot did not render through RADV: ${dev:-no Vulkan device line}"
    elif [ "$frame" != 1 ]; then echo "TOOL godot rendered no frame that read back"
    else echo "GPU $dev"; fi
    # On failure the end of Godot's and Xvfb's output, as printable text, so a failed window says why.
    if [ "$log_over" = 1 ] || [ "$rc" != 0 ] || [[ $dev != *RADV* ]] || [ "$frame" != 1 ]; then
      tail -c 65536 "$p/godot.log" 2>/dev/null | tail -n 30 | clean | sed 's/^/LOG godot: /' || true
      tail -c 65536 "$p/xvfb.log" 2>/dev/null | tail -n 10 | clean | sed 's/^/LOG xvfb: /' || true
    fi
  fi
  rm -rf "${root:?}/work/gpuprobe"
  echo probe-done
  ;;
*) echo "usage: see the header" >&2; exit 2 ;;
esac
