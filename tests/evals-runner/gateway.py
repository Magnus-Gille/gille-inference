"""Fake gateway for run.sh: /healthz is open, everything else needs the CI key."""
import http.server
import os
import sys

KEY = open(os.environ["CREDENTIALS_DIRECTORY"] + "/key").read().strip()


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        allowed = self.path == "/healthz" or self.headers.get("authorization") == f"Bearer {KEY}"
        self.send_response(200 if allowed else 401)
        self.send_header("content-length", "2")
        self.end_headers()
        self.wfile.write(b"{}")

    def log_message(self, *args):
        pass


http.server.ThreadingHTTPServer((sys.argv[1], 8080), Handler).serve_forever()
