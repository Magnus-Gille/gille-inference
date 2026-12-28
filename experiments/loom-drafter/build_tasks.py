"""Builds tasks.json from files in the public gille-inference repository. Usage: build_tasks.py REPO OUT"""
import json, subprocess, sys
repo, out = sys.argv[1:3]
rev = subprocess.run(["git", "-C", repo, "rev-parse", "origin/main"], capture_output=True, text=True, check=True).stdout.strip()

def src(path, chars, start=0):
    text = subprocess.run(["git", "-C", repo, "show", f"{rev}:{path}"], capture_output=True, text=True, check=True).stdout
    part = text[start:start + chars]
    assert len(part) == chars, (path, len(text))
    return f"<file path=\"{path}\">\n{part}\n</file>\n"

WRITE = [{"type": "function", "function": {"name": "write_file", "description": "Write a complete file to the workspace.",
          "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "content": {"type": "string"}},
                         "required": ["path", "content"]}}}]
SYSTEM = "You are a coding agent working in a repository. Do exactly the next step that is asked for."
SHORT, LONG = 9000, 44000
GW, SUITE, ARCH, DEPLOY = "src/homeserver/gateway.ts", "scripts/release-canary-suite.py", "docs/architecture.md", "deploy/README.md"
steps = []
for size, n in (("short", SHORT), ("long", LONG)):
    steps += [
        (f"{size}-code-1", size, "code", src(SUITE, n, 20000) + "Rewrite the last complete function in this file with clearer names and full type hints. Output only the code.", None),
        (f"{size}-code-2", size, "code", src(GW, n, 60000) + "Write a Vitest test file with several cases for one function in this excerpt. Output only the code.", None),
        (f"{size}-tool-1", size, "tool", src(SUITE, n, 40000) + "Call write_file to create tests/test_helpers.py with unit tests for three functions in this file.", WRITE),
        (f"{size}-tool-2", size, "tool", src(GW, n, 120000) + "Call write_file to create docs/notes.md with a detailed description of what this code does.", WRITE),
        (f"{size}-text-1", size, "text", src(DEPLOY, n, 10000) + "Explain to a new colleague, in about 300 words of running prose, what this document covers.", None),
        (f"{size}-text-2", size, "text", src(DEPLOY, n, 47000) + "Skriv en sammanfattning på svenska i löpande text, ungefär 300 ord.", None),
    ]
tasks = [{"id": i, "size": s, "kind": k, "tools": t,
          "messages": [{"role": "system", "content": SYSTEM}, {"role": "user", "content": p}]} for i, s, k, p, t in steps]
json.dump({"source_commit": rev, "tasks": tasks}, open(out, "w"), ensure_ascii=False, indent=1)
