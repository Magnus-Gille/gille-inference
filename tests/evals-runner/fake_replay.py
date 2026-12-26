"""Stands in for evals' run_replay.py in run.sh: checks what the unit gives a real run."""
import argparse
import json
import os
import subprocess
import sys
import urllib.request
from pathlib import Path

ap = argparse.ArgumentParser()
ap.add_argument("--sandbox", action="store_true")
ap.add_argument("--exit", type=int)
for name in ("file", "deps", "repos-root", "out", "details-out", "artifacts", "run-key"):
    ap.add_argument("--" + name)
args = ap.parse_args()
print("replay starts")
if args.exit:
    sys.exit(args.exit)

assert Path(args.file).read_text() == "tickets"
request = urllib.request.Request(os.environ["M5_GATEWAY_URL"] + "/v1/models",
                                 headers={"authorization": "Bearer " + os.environ["M5_API_KEY"]})
assert urllib.request.urlopen(request, timeout=20).status == 200
subprocess.run(["git", "-C", f"{args.repos_root}/munin-memory", "archive", "--output=/tmp/tree.tar", "main"], check=True)
assert list(Path(args.deps).glob("munin-memory-*/node_modules/typescript/package.json"))
config = json.loads(Path(os.environ["OPENCODE_CONFIG_DIR"], "opencode.json").read_text())
token = subprocess.run(config["identities"]["m5"]["command"], capture_output=True, text=True, check=True).stdout
assert token.strip() == os.environ["M5_API_KEY"], "the OpenCode identity command does not print the key"
pi = json.loads(Path(os.environ["PI_CODING_AGENT_DIR"], "models.json").read_text())["providers"]["inference-gille"]
token = subprocess.run(["/bin/sh", "-c", pi["apiKey"].removeprefix("!")], capture_output=True, text=True, check=True).stdout
assert token.strip() == os.environ["M5_API_KEY"], "pi's key command does not print the key"
settings = config["providers"]["homebox"]
assert pi["baseUrl"] == settings["settings"]["baseURL"]
limits = {m["id"]: {"context": m["contextWindow"], "output": m["maxTokens"]} for m in pi["models"]}
assert limits == {name: m["limit"] for name, m in settings["models"].items()}, "the harnesses have different limits"
subprocess.run(["pi", "--version"], check=True, env={**os.environ, "PI_OFFLINE": "1"})
# The sandbox that trials use, inside this unit.
sandbox = Path(__file__).resolve().parents[1] / "sandbox.py"
subprocess.run([sys.executable, "-I", str(sandbox), "self-test"], check=True)
Path(args.out).write_text('{"outcome": "pass"}\n')
