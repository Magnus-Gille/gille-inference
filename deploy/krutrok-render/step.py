#!/usr/bin/python3 -I
"""Runs one step of a krutrok render job inside the krutrok-job sandbox (INFER-562).

  step.py STEPFILE TOOLS WORK HOME BINDIR

STEPFILE holds {"argv": [...]} written by the root dispatcher (validated by job.py); TOOLS maps
tool names to absolute paths. The step starts in WORK/src with a fixed environment. Nothing here
is a security boundary: the sandbox unit is. This only turns a validated argv into an exec
without passing it through systemd's or a shell's parsing.
"""
import json
import os
import sys

stepfile, toolsfile, work, home, bindir = sys.argv[1:6]
with open(stepfile) as f:
    argv = json.load(f)["argv"]
with open(toolsfile) as f:
    tools = json.load(f)
path = tools[argv[0]]
os.chdir(os.path.join(work, "src"))
env = {
    "HOME": home,
    "PATH": bindir + ":/usr/bin:/bin",
    "LANG": "C.UTF-8",
    "TMPDIR": "/tmp",
    "XDG_RUNTIME_DIR": "/tmp",
    "KRUTROK_WORK": work,
    "KRUTROK_SRC": os.path.join(work, "src"),
    "KRUTROK_OUT": os.path.join(work, "out"),
    # INFER-633: "1" when the dispatcher gave this step the GPU's render node (art session window).
    "KRUTROK_GPU": "1" if os.path.isdir("/dev/dri") else "0",
}
# INFER-633: GPU step units carry MESA_VK_WSI_DEBUG=sw (Xvfb has no DRI3, without which RADV
# cannot present and Vulkan tools fall back to llvmpipe). Only that value is passed on.
if os.environ.get("MESA_VK_WSI_DEBUG") == "sw" and os.path.isdir("/dev/dri"):
    env["MESA_VK_WSI_DEBUG"] = "sw"
sys.stdout.flush()
os.execve(path, [argv[0]] + argv[1:], env)
