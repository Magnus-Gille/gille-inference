"""Fake gateway for run.sh: /healthz is open, everything else needs a CI key, and each key has one model."""
import http.server
import json
import os
import sys

MODELS = {open(f"{os.environ['CREDENTIALS_DIRECTORY']}/{name}").read().strip(): model
          for name, model in (("key", "replay-model"), ("test-key", "test-model"))}


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.answer(200 if self.path == "/healthz" or self.model() else 401)

    def do_POST(self):
        asked = json.loads(self.rfile.read(int(self.headers["content-length"])))["model"]
        self.answer(401 if not self.model() else 200 if asked == self.model() else 403)

    def model(self):
        return MODELS.get(self.headers.get("authorization", "").removeprefix("Bearer "))

    def answer(self, status):
        self.send_response(status)
        self.send_header("content-length", "2")
        self.end_headers()
        self.wfile.write(b"{}")

    def log_message(self, *args):
        pass


http.server.ThreadingHTTPServer((sys.argv[1], 8080), Handler).serve_forever()
