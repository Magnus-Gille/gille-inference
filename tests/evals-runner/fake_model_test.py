"""Stands in for evals' tools/hard_tasks/run.py in run.sh: one answer per start, done after two."""
import argparse
import json
import os
import sys
import urllib.error
import urllib.request

ap = argparse.ArgumentParser()
ap.add_argument("--tasks", required=True)
ap.add_argument("--out", required=True)
args = ap.parse_args()
print("model test starts")
assert open(args.tasks).read() == "tasks"
assert os.environ["M5_GPU_LOCAL"] == "1"


def ask(model):
    request = urllib.request.Request(
        os.environ["M5_GATEWAY_URL"] + "/v1/chat/completions", data=json.dumps({"model": model}).encode(),
        headers={"authorization": "Bearer " + os.environ["M5_API_KEY"], "content-type": "application/json"})
    try:
        return urllib.request.urlopen(request, timeout=20).status
    except urllib.error.HTTPError as error:
        return error.code


assert (ask("test-model"), ask("replay-model")) == (200, 403), "not the key for model tests"
with open(args.out, "a") as rows:
    rows.write("{}\n")
sys.exit(0 if len(open(args.out).readlines()) == 2 else 4)
