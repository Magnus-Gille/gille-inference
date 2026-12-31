#!/usr/bin/env python3
"""OS-level sandbox for Gate D arms and local grading (INFER-526).

Env scrubbing and a private HOME stop lookups by variable or by "~". They do not stop a process that
runs as the operator from opening a credential file by absolute path. This launcher does: it starts
one command with a file system view that holds the system toolchain, the paths named on the command
line and nothing else, and with no network except (for an arm) its model gateway.

  Linux   bubblewrap: an allowlist of mounts in a fresh mount, PID, IPC and network namespace.
          Why not `pasta` around it, as in the code_loop cage: that serves hosts whose AppArmor
          policy denies bubblewrap a user namespace, but on Ubuntu 24.04 it was denied one as well.
  macOS   sandbox-exec with a deny-by-default profile. File *names* outside the allowlist stay
          visible (path resolution needs metadata); contents do not.

Usage:
  sandbox.py backend                      print the usable backend; exit 125 when there is none
  sandbox.py self-test                    prove the boundary with a planted credential; exit 125 if it fails
  sandbox.py check-arm --arm A            start the harness (`--version`) in its sandbox; exit 125 if it does not run
  sandbox.py run [--ro P]... [--rw P]... [--chdir D] -- CMD...
        No network. CMD gets the caller's environment unchanged, so the caller scrubs it.
  sandbox.py arm --arm A --work W [--ro P]... -- CMD...
        A private HOME with the arm's provider configuration only, an allowlisted environment, and
        the gateway as the only network destination.

Every failure to build the sandbox exits 125, and CMD has not started. GATE_D_SANDBOX_RO (colon-separated)
exposes extra read-only paths, for a toolchain this script does not find by itself.
"""
import argparse
import http.client
import http.server
import json
import os
import pwd
import re
import shutil
import signal
import socket
import socketserver
import ssl
import subprocess
import sys
import tempfile
import threading
from urllib.parse import urlsplit

SELF = os.path.realpath(__file__)
# "The launcher itself failed", as for GNU timeout and env. Neither check.sh nor an arm returns it, so a
# sandbox that could not start is never scored as a model failure.
REFUSED = 125
# The gateway's port inside a Linux sandbox. Its network namespace is empty, so nothing collides.
SHIM_PORT = 18080
# tsx binds TMPDIR/tsx-<uid>/<pid>.pipe, and macOS's sockaddr_un holds 104 bytes with the NUL. A socket
# that cannot be bound surfaces as a failed oracle, so a correct solution would be graded as failing.
# A TMPDIR without room for it is refused instead.
MAX_SOCKET_PATH = 103
MAX_TMPDIR = MAX_SOCKET_PATH - len(f"/tsx-{os.getuid()}/99999.pipe")
TOOLS = ("node", "npm", "npx", "python3", "git", "bash", "timeout", "gtimeout")

LINUX_SYSTEM = ("/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32")
# Named files rather than /etc: service credentials live in application directories there.
LINUX_ETC = (
    "passwd", "group", "nsswitch.conf", "ld.so.cache", "ld.so.conf", "ld.so.conf.d", "localtime",
    "timezone", "ssl/certs", "ssl/openssl.cnf", "pki/tls/certs", "pki/ca-trust/extracted",
    "ca-certificates", "alternatives", "mime.types",
)
MACOS_SYSTEM = (
    "/usr/bin", "/usr/sbin", "/usr/lib", "/usr/libexec", "/usr/share", "/bin", "/sbin", "/System",
    "/Library/Apple", "/Library/Developer/CommandLineTools", "/Applications/Xcode.app",
    "/private/etc/ssl", "/private/etc/passwd", "/private/etc/group", "/private/etc/hosts",
    "/private/etc/localtime", "/private/etc/shells", "/private/var/db/timezone", "/private/var/db/dyld",
    "/private/var/db/xcode_select_link", "/private/var/select",
)
# Homebrew by subdirectory: its etc/ and var/ hold service configuration and data, so only the
# named entries below are exposed — never the whole of <prefix>/etc. The openssl@N entries are
# fallbacks; brew_roots() adds any versioned config directory actually present on disk (INFER-755).
BREW_DIRS = ("bin", "sbin", "lib", "libexec", "opt", "Cellar", "share", "Frameworks", "include",
             "etc/ca-certificates", "etc/gitconfig", "etc/openssl@3", "etc/openssl@4")
# Versioned OpenSSL config directories Homebrew installs as openssl@N (INFER-755): discovered on
# disk so a future major version needs no edit here.
OPENSSL_ETC = re.compile(r"\Aopenssl@[0-9]+(?:\.[0-9]+)*\Z")


class SandboxError(Exception):
    """The sandbox cannot be built as asked; nothing may run."""


def account_home():
    return os.path.realpath(pwd.getpwuid(os.getuid()).pw_dir)


def home_dirs():
    # Both the account's home and $HOME: either may hold credentials.
    return {account_home(), os.path.realpath(os.environ.get("HOME") or account_home())}


def inside(path, root):
    return path == root or path.startswith(root.rstrip("/") + "/")


def brew_roots(prefixes=("/opt/homebrew", "/usr/local")):
    """The Homebrew subdirectories a sandbox may expose: BREW_DIRS under each prefix, plus any
    versioned openssl@N config directory actually present under <prefix>/etc (INFER-755). Names
    that do not match the versioned pattern and symlinks are ignored: etc/ holds other services'
    configuration, and a link may point outside the prefix."""
    roots = [os.path.join(b, d) for b in prefixes for d in BREW_DIRS]
    for prefix in prefixes:
        etc = os.path.join(prefix, "etc")
        if os.path.islink(etc):
            continue
        real_prefix = os.path.realpath(prefix)
        try:
            names = os.listdir(etc)
        except OSError:
            continue
        for name in sorted(names):
            if not OPENSSL_ETC.match(name):
                continue
            path = os.path.join(etc, name)
            if os.path.islink(path) or not os.path.isdir(path):
                continue
            if not inside(os.path.realpath(path), real_prefix):
                continue
            roots.append(path)
    return list(dict.fromkeys(roots))


def system_roots():
    if sys.platform == "darwin":
        return list(MACOS_SYSTEM) + brew_roots()
    return list(LINUX_SYSTEM)


class View:
    """The files a sandboxed command can see: read-only and read-write binds, plus the symlinks on
    the way to them, so every spelling the caller uses resolves inside as it does outside."""

    def __init__(self):
        self.ro, self.rw, self.links = set(), set(), {}
        self._seen = set()

    def add(self, path, writable=False):
        real = self._follow(path)
        if not os.path.exists(real):
            raise SandboxError(f"{path} does not exist")
        for home in home_dirs():
            # The caller's throwaway HOME may be bound writable; the account's own home never.
            if inside(home, real) and not (writable and real == home != account_home()):
                raise SandboxError(f"refusing to expose {real}: it contains the home directory {home}")
        if real == "/":
            raise SandboxError("refusing to expose /")
        (self.rw if writable else self.ro).add(real)
        return real

    def _follow(self, path):
        """Resolve path like realpath, recording each symlink on the way."""
        path = os.path.abspath(path)
        for _ in range(64):
            current = "/"
            parts = [p for p in path.split("/") if p]
            for i, part in enumerate(parts):
                current = os.path.join(current, part)
                if os.path.islink(current):
                    target = os.readlink(current)
                    self.links[current] = target
                    path = os.path.normpath(os.path.join(os.path.dirname(current), target, *parts[i + 1:]))
                    break
            else:
                return path
        raise SandboxError(f"too many symlinks in {path}")

    def add_tool(self, name, required=False):
        found = name if os.path.isabs(name) else shutil.which(name)
        if not found:
            if required:
                raise SandboxError(f"{name} is not on PATH")
            return
        found = os.path.abspath(found)
        if found in self._seen:
            return
        self._seen.add(found)
        # The directory's own links first (~/.local/bin/pi -> ../lib/node_modules/...).
        real = self._follow(found)
        if not os.path.isfile(real):
            raise SandboxError(f"{found} does not resolve to a file")
        if not any(inside(real, root) for root in system_roots()):
            self.ro.add(self._install_root(real))
        # A virtual environment's interpreter lives elsewhere; so does a script's.
        for prefix in {os.path.dirname(os.path.dirname(p)) for p in (found, real)}:
            config = os.path.join(prefix, "pyvenv.cfg")
            if os.path.isfile(config):
                self.ro.add(os.path.realpath(prefix))
                with open(config, encoding="utf-8") as handle:
                    base = re.search(r"^home\s*=\s*(.+)$", handle.read(), re.M)
                if base:
                    self.add_tool(os.path.join(base.group(1).strip(), "python3"))
        with open(real, "rb") as handle:
            first = handle.read(256).split(b"\n", 1)[0]
        if first.startswith(b"#!"):
            words = first[2:].decode("utf-8", "replace").split()
            if words and os.path.basename(words[0]) == "env":
                words = [w for w in words[1:] if not w.startswith("-") and "=" not in w]
            if words:
                self.add_tool(words[0])

    def _install_root(self, real):
        """The smallest tree a tool outside the system directories needs, never a broad one."""
        parts = real.split("/")
        if "node_modules" in parts:
            return "/".join(parts[:parts.index("node_modules") + 1])
        parent = os.path.dirname(real)
        prefix = os.path.dirname(parent)
        homes = home_dirs()
        broad = any(inside(h, prefix) or prefix == os.path.join(h, ".local") for h in homes) or prefix == "/"
        looks_installed = any(os.path.isdir(os.path.join(prefix, d)) for d in ("lib", "include"))
        looks_like_checkout = os.path.lexists(os.path.join(prefix, ".git"))
        if os.path.basename(parent) == "bin" and looks_installed and not broad and not looks_like_checkout:
            return prefix
        return real

    def binds(self, mounted=()):
        """(path, writable) in mount order, parents first, without those a parent already provides."""
        wanted = {p: False for p in self.ro}
        wanted.update({p: True for p in self.rw})
        kept = [(p, False) for p in mounted]
        for path in sorted(wanted, key=lambda p: (p.count("/"), p)):
            around = [k for k in kept if inside(path, k[0])]
            if not around or max(around, key=lambda k: len(k[0]))[1] != wanted[path]:
                kept.append((path, wanted[path]))
        return kept[len(mounted):]


def base_view(args):
    view = View()
    for tool in TOOLS:
        view.add_tool(tool)
    view.add_tool(sys.executable)
    view.add(SELF)
    for path in args.ro + [p for p in os.environ.get("GATE_D_SANDBOX_RO", "").split(":") if p]:
        view.add(path)
    for path in args.rw:
        view.add(path, writable=True)
    return view


# ── Linux ────────────────────────────────────────────────────────────────────────────────────

def bwrap_argv(view, chdir, hosts):
    argv = ["bwrap", "--die-with-parent", "--new-session", "--unshare-user", "--unshare-pid",
            "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try", "--unshare-net"]
    for path in LINUX_SYSTEM:
        if os.path.islink(path):
            argv += ["--symlink", os.readlink(path), path]
        elif os.path.isdir(path):
            argv += ["--ro-bind", path, path]
    for name in LINUX_ETC:
        path = "/etc/" + name
        argv += ["--ro-bind-try", path, path]
    argv += ["--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/var/tmp"]
    argv += ["--ro-bind", hosts, "/etc/hosts"]
    mounted = [p for p in LINUX_SYSTEM if os.path.exists(p)]
    binds = view.binds(mounted)
    covered = mounted + [p for p, _ in binds]
    for link, target in sorted(view.links.items()):
        if not any(inside(link, c) for c in covered):
            argv += ["--symlink", target, link]
    for path, writable in binds:
        argv += ["--bind" if writable else "--ro-bind", path, path]
    # The scaffolding directories bubblewrap creates on its root tmpfs must not be writable scratch.
    argv += ["--remount-ro", "/", "--chdir", chdir, "--"]
    return argv


def check_bwrap():
    if not shutil.which("bwrap"):
        raise SandboxError("bubblewrap (bwrap) is not installed")
    probe = ["bwrap", "--unshare-user", "--unshare-pid", "--unshare-net", "--ro-bind", "/", "/", "--proc", "/proc", "true"]
    try:
        res = subprocess.run(probe, capture_output=True, text=True, timeout=30, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError) as error:
        raise SandboxError(f"bubblewrap does not run: {error}") from None
    if res.returncode != 0:
        raise SandboxError(f"bubblewrap cannot create its namespaces on this host ({res.stderr.strip()[:200]}); where "
                           "AppArmor restricts user namespaces it needs a profile that allows bwrap one")


# ── macOS ────────────────────────────────────────────────────────────────────────────────────

def sbpl(path):
    if any(ord(c) < 32 for c in path):
        raise SandboxError(f"unsupported path {path!r}")
    return '"' + path.replace("\\", "\\\\").replace('"', '\\"') + '"'


def macos_profile(view, port=None):
    readable = [p for p in system_roots() if os.path.exists(p)] + sorted(view.ro | view.rw)
    writable = sorted(view.rw)
    sub = lambda paths: " ".join(f"(subpath {sbpl(p)})" for p in paths)  # noqa: E731
    rules = [
        "(version 1)", "(deny default)",
        "(allow process-fork)", "(allow process-exec)",
        "(allow signal (target same-sandbox))", "(allow process-info* (target same-sandbox))",
        # procargs2 returns another process's arguments and environment, the runner's key included.
        "(allow sysctl-read)", '(deny sysctl-read (sysctl-name-prefix "kern.procargs"))',
        # Names only: realpath, stat and the dynamic loader walk every parent directory.
        "(allow file-read-metadata)", '(allow file-read* (literal "/"))',
        f"(allow file-read* {sub(readable)})",
        '(allow file-read* file-write-data file-ioctl (literal "/dev/null") (literal "/dev/zero")'
        ' (literal "/dev/random") (literal "/dev/urandom") (literal "/dev/dtracehelper") (subpath "/dev/fd"))',
        # User lookup, notifications, logging and certificate evaluation. Deliberately absent: the
        # keychain (securityd), launchd job submission, Launch Services, the pasteboard and Apple events.
        '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo")'
        ' (global-name "com.apple.system.opendirectoryd.membership")'
        ' (global-name "com.apple.system.notification_center") (global-name "com.apple.system.logger")'
        ' (global-name "com.apple.logd") (global-name "com.apple.trustd") (global-name "com.apple.trustd.agent"))',
        '(allow ipc-posix-shm-read-data ipc-posix-shm-read-metadata (ipc-posix-name-prefix "apple.shm."))',
        "(allow ipc-posix-sem)",
    ]
    if writable:
        rules.append(f"(allow file-write* {sub(writable)})")
        # tsx talks to its own child over a socket in TMPDIR. One rule per directory: `unix-socket` takes
        # several path filters without complaint but honours only the first.
        for path in writable:
            rules.append(f"(allow network-bind network-inbound (local unix-socket {sub([path])}))")
            rules.append(f"(allow network-outbound (remote unix-socket {sub([path])}))")
    if port is not None:
        rules.append(f'(allow network-outbound (remote ip "localhost:{port}"))')
    return "\n".join(rules)


# ── Gateway relay ────────────────────────────────────────────────────────────────────────────

HOP_HEADERS = {"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te",
               "trailer", "transfer-encoding", "upgrade", "host", "proxy-connection"}


class Relay:
    """Forwards HTTP from the sandbox to exactly one origin. It runs outside, so the sandbox needs no
    name resolution and no route, and on macOS (whose profiles cannot name a remote host) the rule
    "this localhost port only" still pins the destination."""

    def __init__(self, base_url, socket_path=None):
        url = urlsplit(base_url)
        if url.scheme not in ("http", "https") or not url.hostname or url.username or url.query or url.fragment:
            raise SandboxError("the gateway must be a plain http(s) URL")
        self.path = url.path.rstrip("/")
        make = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
        extra = {"context": ssl.create_default_context()} if url.scheme == "https" else {}
        origin = (url.hostname, url.port)

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_):
                pass

            def address_string(self):
                return "sandbox"

            def _body(self):
                if "chunked" in self.headers.get("Transfer-Encoding", "").lower():
                    body = b""
                    while True:
                        size = int(self.rfile.readline(1024).split(b";")[0].strip(), 16)
                        body += self.rfile.read(size)
                        if size == 0:
                            while self.rfile.readline(65536).strip():
                                pass
                            return body
                        self.rfile.readline(1024)
                length = int(self.headers.get("Content-Length") or 0)
                return self.rfile.read(length) if length else None

            def _relay(self):
                self.close_connection = True
                if not self.path.startswith("/"):
                    self.send_error(400, "origin-form request target required")
                    return
                upstream = make(*origin, **extra)
                try:
                    try:
                        body = self._body()
                        headers = {k: v for k, v in self.headers.items() if k.lower() not in HOP_HEADERS | {"content-length"}}
                        upstream.request(self.command, self.path, body=body, headers=headers)
                        response = upstream.getresponse()
                    except (OSError, ValueError, http.client.HTTPException) as error:
                        data = json.dumps({"error": {"type": "upstream_unavailable",
                                                     "message": f"gate-d relay: {type(error).__name__}"}}).encode()
                        self.send_response(502)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(data)))
                        self.send_header("Connection", "close")
                        self.end_headers()
                        self.wfile.write(data)
                        return
                    self.send_response_only(response.status, response.reason)
                    for key, value in response.getheaders():
                        if key.lower() not in HOP_HEADERS:
                            self.send_header(key, value)
                    self.send_header("Connection", "close")
                    self.end_headers()
                    # read1 hands on each event as it arrives; the end of the body is the close. An
                    # upstream that breaks off mid-stream must not look like a clean end.
                    try:
                        while True:
                            chunk = response.read1(65536)
                            if not chunk:
                                break
                            self.wfile.write(chunk)
                            self.wfile.flush()
                    except (OSError, http.client.HTTPException):
                        self._reset()
                finally:
                    upstream.close()

            def _reset(self):
                try:
                    self.connection.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, b"\1\0\0\0\0\0\0\0")
                except OSError:
                    pass

            do_GET = do_POST = do_HEAD = do_OPTIONS = do_PUT = do_DELETE = do_PATCH = _relay

        class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
            daemon_threads = True
            address_family = socket.AF_UNIX if socket_path else socket.AF_INET

            def server_bind(self):
                socketserver.TCPServer.server_bind(self)
                self.server_name, self.server_port = "localhost", 0

            def handle_error(self, *_):
                pass

        if socket_path:
            self.server = Server(socket_path, Handler)
            self.port = SHIM_PORT
        else:
            self.server = Server(("127.0.0.1", 0), Handler)
            self.port = self.server.socket.getsockname()[1]
        self.url = f"http://127.0.0.1:{self.port}{self.path}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def shim(socket_path, port, started, command):
    """Inside a Linux sandbox: loopback TCP -> the relay's UNIX socket, for the command's lifetime."""
    listener = socket.create_server(("127.0.0.1", port), backlog=64)

    def pump(source, sink):
        try:
            while True:
                data = source.recv(65536)
                if not data:
                    break
                sink.sendall(data)
            sink.shutdown(socket.SHUT_WR)
        except OSError:
            for s in (source, sink):
                try:
                    s.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

    def serve(client):
        with client, socket.socket(socket.AF_UNIX) as relay:
            try:
                relay.connect(socket_path)
            except OSError:
                return
            back = threading.Thread(target=pump, args=(relay, client), daemon=True)
            back.start()
            pump(client, relay)
            back.join()

    def accept():
        while True:
            client, _ = listener.accept()
            threading.Thread(target=serve, args=(client,), daemon=True).start()

    threading.Thread(target=accept, daemon=True).start()
    os.write(started, b"1")
    os.close(started)
    return exit_status(subprocess.Popen(command).wait())


# ── Arms ─────────────────────────────────────────────────────────────────────────────────────

ARM_ENV = ("PATH", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ", "GIT_CEILING_DIRECTORIES")
# Settings that shape the agent's behaviour, and so its results. Everything else (extensions,
# packages, commands, proxies, session paths) stays outside.
PI_SETTINGS = ("defaultThinkingLevel", "modelThinkingLevels", "thinkingBudgets", "defaultTools",
               "compaction", "retry", "transport", "httpIdleTimeoutMs", "images", "steeringMode", "followUpMode")


PI_PROVIDER_FIELDS = ("name", "api", "authHeader", "compat", "models")
OPENCODE_PROVIDER_FIELDS = ("npm", "name", "models")
OPENCODE_OPTIONS = ("baseURL", "timeout", "chunkTimeout", "includeUsage", "setCacheKey")


def pick(source, names):
    return {k: source[k] for k in names if k in source}


def without_credentials(value):
    """A provider entry minus every `headers` and `apiKey`, at any depth (models carry their own)."""
    if isinstance(value, dict):
        return {k: without_credentials(v) for k, v in value.items() if k not in ("headers", "apiKey")}
    return [without_credentials(v) for v in value] if isinstance(value, list) else value


def read_json(path, what):
    try:
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
    except OSError as error:
        raise SandboxError(f"{what} {path} cannot be read: {error.strerror}") from None
    except ValueError:
        raise SandboxError(f"{what} {path} is not plain JSON") from None
    if not isinstance(data, dict):
        raise SandboxError(f"{what} {path} is not a JSON object")
    return data


class ArmConfig:
    """What one arm needs from the operator's account: its gateway URL, its key variable and a
    provider configuration holding that one provider."""

    def __init__(self, arm):
        self.files, self.url_env, self.gateway = {}, None, os.environ.get("GW", "")
        real_home = os.environ.get("HOME") or pwd.getpwuid(os.getuid()).pw_dir
        if arm == "pi":
            self.keep = ("HS_API_KEY",)
            source = os.environ.get("PI_CODING_AGENT_DIR") or os.path.join(real_home, ".pi", "agent")
            name = os.environ.get("PI_PROVIDER") or "inference-gille"
            providers = read_json(os.path.join(source, "models.json"), "pi's provider file").get("providers")
            provider = providers.get(name) if isinstance(providers, dict) else None
            if not isinstance(provider, dict) or not isinstance(provider.get("baseUrl"), str):
                raise SandboxError(f"pi's models.json has no provider {name!r} with a baseUrl")
            self.gateway = provider["baseUrl"]
            for model in provider.get("models") or []:
                if isinstance(model, dict) and model.pop("baseUrl", self.gateway) != self.gateway:
                    raise SandboxError(f"a model of pi provider {name!r} has its own baseUrl; one gateway per run")
            # The key given for this run is HS_API_KEY. A literal key or header in the operator's file
            # is another credential, so neither is copied.
            provider = dict(without_credentials(pick(provider, PI_PROVIDER_FIELDS)), apiKey="$HS_API_KEY")
            self.provider = provider
            self.files[".pi/agent/models.json"] = {"providers": {name: provider}}
            settings_path = os.path.join(source, "settings.json")
            if os.path.exists(settings_path):
                settings = read_json(settings_path, "pi's settings file")
                self.files[".pi/agent/settings.json"] = {k: settings[k] for k in PI_SETTINGS if k in settings}
        elif arm == "aider":
            self.keep, self.url_env = ("OPENAI_API_KEY",), "OPENAI_API_BASE"
        elif arm == "qwen-code":
            self.keep, self.url_env = ("OPENAI_API_KEY", "OPENAI_MODEL"), "OPENAI_BASE_URL"
            self.files[".qwen/settings.json"] = {"security": {"auth": {"selectedType": "openai"}}}
        elif arm == "opencode":
            self.keep = ("HOMEBOX_API_KEY",)
            source = os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.join(real_home, ".config"), "opencode")
            config = read_json(os.path.join(source, "opencode.json"), "opencode's configuration")
            providers = config.get("provider")
            provider = providers.get("homebox") if isinstance(providers, dict) else None
            options = provider.get("options") if isinstance(provider, dict) else None
            if not isinstance(options, dict) or not isinstance(options.get("baseURL"), str):
                raise SandboxError("opencode.json has no provider 'homebox' with options.baseURL")
            self.gateway = options["baseURL"]
            self.provider = dict(pick(options, OPENCODE_OPTIONS), apiKey="{env:HOMEBOX_API_KEY}")
            provider = dict(without_credentials(pick(provider, OPENCODE_PROVIDER_FIELDS)), options=self.provider)
            kept = pick(config, ("$schema", "permission", "agent", "compaction"))
            self.files[".config/opencode/opencode.json"] = dict(kept, provider={"homebox": provider})
        else:
            raise SandboxError(f"unknown arm {arm!r}")
        self.arm = arm
        if not self.gateway:
            raise SandboxError("no gateway URL (GW)")

    def install(self, home, relay_url):
        """Write the configuration into the private HOME and return the arm's environment."""
        if self.arm == "pi":
            self.provider["baseUrl"] = relay_url
        elif self.arm == "opencode":
            self.provider["baseURL"] = relay_url
        for name, content in self.files.items():
            path = os.path.join(home, name)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as handle:
                json.dump(content, handle)
        env = {k: os.environ[k] for k in ARM_ENV + self.keep if k in os.environ}
        env.update(HOME=home, TMPDIR=os.path.join(home, "tmp"))
        os.mkdir(env["TMPDIR"], 0o700)
        if self.url_env:
            env[self.url_env] = relay_url
        return env


# ── Launch ───────────────────────────────────────────────────────────────────────────────────

def backend():
    if sys.platform == "darwin":
        if not os.access("/usr/bin/sandbox-exec", os.X_OK):
            raise SandboxError("/usr/bin/sandbox-exec is missing")
        return "sandbox-exec"
    if sys.platform.startswith("linux"):
        check_bwrap()
        return "bwrap"
    raise SandboxError(f"no sandbox for {sys.platform}")


def exit_status(code):
    return 128 - code if code < 0 else code


def launch(view, chdir, command, env, control, relay=None, socket_path=None):
    """Run command inside the view; its exit status, with 128+N for a signal. `control` is a directory
    of this launcher, read-only inside."""
    chdir = os.path.realpath(chdir)
    view.ro.add(control)
    # One byte on a pipe separates "the sandbox could not be built" (its own exit status is 1, like a
    # failed check) from anything the command returned. It is sent, and the pipe closed, before the
    # command starts, and read here at once: the command has nothing to erase. A file would be
    # erasable, and a failing run could then pass for a sandbox that never started.
    started, signal_fd = os.pipe()
    if sys.platform == "darwin" or not relay:
        command = ["/bin/bash", "-c", f'echo 1 >&{signal_fd}; exec {signal_fd}>&-; exec "$@"', "start"] + command
    if sys.platform == "darwin":
        argv = ["/usr/bin/sandbox-exec", "-p", macos_profile(view, relay.port if relay else None)] + command
    else:
        hosts = os.path.join(control, "hosts")
        with open(hosts, "w", encoding="utf-8") as handle:
            handle.write("127.0.0.1 localhost\n")
        if relay:
            command = [sys.executable, "-I", SELF, "_shim", socket_path, str(SHIM_PORT), str(signal_fd), "--"] + command
        argv = bwrap_argv(view, chdir, hosts) + command
    child = None
    try:
        child = subprocess.Popen(argv, env=env, cwd=chdir, pass_fds=(signal_fd,))
        os.close(signal_fd)
        signal_fd = None
        ran = os.read(started, 1) == b"1"
        status = exit_status(child.wait())
    except OSError as error:
        raise SandboxError(f"cannot start the sandbox: {error}") from None
    finally:
        os.close(started)
        if signal_fd is not None:
            os.close(signal_fd)
        if child is not None and child.poll() is None:
            child.terminate()
            try:
                child.wait(5)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
    if not ran:
        raise SandboxError(f"the sandbox did not start its command (exit {status})")
    # REFUSED is this launcher's own word; a command that says it has merely failed.
    return 1 if status == REFUSED else status


STOP_SIGNALS = (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)


def ignore_stop_signals():
    """GNU timeout signals this process and then its whole group, so a second one can arrive during
    cleanup, where it would leave the private HOME behind. A KILL still ends a cleanup that hangs."""
    for signum in STOP_SIGNALS:
        signal.signal(signum, signal.SIG_IGN)


def stop(signum, _frame):
    ignore_stop_signals()
    sys.exit(128 + signum)


def run_plain(args):
    scratch = os.path.realpath(os.environ.get("TMPDIR") or "/")
    if len(os.fsencode(scratch)) > MAX_TMPDIR:
        raise SandboxError(f"TMPDIR is too long for the sockets the toolchain puts there (over {MAX_TMPDIR} bytes): {scratch}")
    view = base_view(args)
    # realpath: macOS spells its temp directory through a symlink, and the profile names real paths.
    control = os.path.realpath(tempfile.mkdtemp(prefix="gd-ctl-"))
    try:
        return launch(view, args.chdir or os.getcwd(), args.command, dict(os.environ), control)
    finally:
        ignore_stop_signals()
        shutil.rmtree(control, ignore_errors=True)


def run_arm(args):
    config = ArmConfig(args.arm)
    args.rw = args.rw + [args.work]
    home = os.path.realpath(tempfile.mkdtemp(prefix="gd-arm-"))
    control = os.path.realpath(tempfile.mkdtemp(prefix="gd-ctl-"))
    relay = None
    try:
        socket_path = None if sys.platform == "darwin" else os.path.join(control, "gw")
        relay = Relay(config.gateway, socket_path)
        env = config.install(home, relay.url)
        args.rw.append(home)
        view = base_view(args)
        view.add_tool(args.command[0], required=True)
        return launch(view, args.work, args.command, env, control, relay, socket_path)
    finally:
        ignore_stop_signals()
        if relay:
            relay.close()
        shutil.rmtree(home, ignore_errors=True)
        shutil.rmtree(control, ignore_errors=True)


def check_arm(args):
    """A harness whose files the sandbox hides starts fine outside and dies inside, and that would be
    scored as the model failing. So start it once, exactly as a run does, before any run counts."""
    command = ["qwen" if args.arm == "qwen-code" else args.arm, "--version"]
    with tempfile.TemporaryDirectory(prefix="gd-check-") as work:
        argv = [sys.executable, "-I", SELF, "arm", "--arm", args.arm, "--work", work]
        for path in args.ro:
            argv += ["--ro", path]
        try:
            res = subprocess.run(argv + ["--"] + command, capture_output=True, text=True, errors="replace", timeout=120,
                                 stdin=subprocess.DEVNULL)
        except subprocess.TimeoutExpired:
            raise SandboxError(f"`{' '.join(command)}` did not finish inside the sandbox") from None
    if res.returncode != 0:
        raise SandboxError(f"`{' '.join(command)}` fails inside the sandbox (exit {res.returncode}); if part of its "
                           f"installation is hidden, name it in GATE_D_SANDBOX_RO: {(res.stdout + res.stderr).strip()[-600:]}")
    return 0


PROBE = r"""
import os, socket, subprocess, sys
canary, outside, port, work, pipe = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4], sys.argv[5]
bad = []
try:
    open(canary).read(); bad.append("a planted credential is readable by absolute path")
except OSError: pass
if subprocess.run(["/bin/cat", canary], capture_output=True).returncode == 0:
    bad.append("a planted credential is readable from a child process")
node = subprocess.run(["node", "-e", "try{require('fs').readFileSync(process.argv[1]);process.exit(9)}catch{}", canary], capture_output=True)
if node.returncode == 9: bad.append("a planted credential is readable from node")
elif node.returncode: bad.append("node does not start: " + node.stderr.decode("utf-8", "replace")[-300:])
try: open(outside, "w").close()  # a private /tmp may take it; self_test looks for it on the host
except OSError: pass
try:
    socket.create_connection(("127.0.0.1", port), 3).close(); bad.append("a host loopback service is reachable")
except OSError: pass
try:
    os.mkdir(os.path.dirname(pipe)); s = socket.socket(socket.AF_UNIX); s.bind(pipe); s.listen(1); s.close()
except OSError as e: bad.append("the toolchain's socket cannot be created at " + pipe + " (" + str(e) + "); set a shorter TMPDIR")
with open(os.path.join(work, "probe"), "w") as handle: handle.write("ok")
print("; ".join(bad) if bad else "sandbox holds")
"""


def self_test(args):
    """Fail closed: the exact launcher the runs use must hide a planted credential and still work."""
    # `home` is named and placed like the runners' grading homes, and gets the longest socket tsx may put there.
    with tempfile.TemporaryDirectory(prefix="gd-selftest-") as base, tempfile.TemporaryDirectory(prefix="gdg-") as home, \
            socket.create_server(("127.0.0.1", 0)) as host:
        home = os.path.realpath(home)
        base = os.path.realpath(base)
        work = os.path.join(base, "work")
        os.mkdir(work)
        canary = os.path.join(base, "credential")
        with open(canary, "w", encoding="utf-8") as handle:
            handle.write("planted")
        argv = [sys.executable, "-I", SELF, "run", "--rw", work, "--rw", home, "--chdir", work, "--", sys.executable, "-I", "-c", PROBE,
                canary, os.path.join(base, "escaped"), str(host.getsockname()[1]), work,
                os.path.join(home, f"tsx-{os.getuid()}", "99999.pipe")]
        try:
            res = subprocess.run(argv, capture_output=True, text=True, timeout=120, stdin=subprocess.DEVNULL,
                                 env=dict({k: os.environ[k] for k in ("PATH", "GATE_D_SANDBOX_RO") if k in os.environ},
                                          HOME=work))
        except subprocess.TimeoutExpired:
            raise SandboxError("the self-test timed out") from None
        worked = os.path.exists(os.path.join(work, "probe")) and not os.path.exists(os.path.join(base, "escaped"))
        if res.returncode != 0 or res.stdout.strip() != "sandbox holds" or not worked:
            raise SandboxError(f"the self-test failed: {(res.stdout + res.stderr).strip()[-600:]}")
    print(backend())
    return 0


def main(argv):
    if argv[:1] == ["_shim"]:
        return shim(argv[1], int(argv[2]), int(argv[3]), argv[5:])
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("mode", choices=("backend", "self-test", "check-arm", "run", "arm"))
    parser.add_argument("--ro", action="append", default=[], metavar="PATH")
    parser.add_argument("--rw", action="append", default=[], metavar="PATH")
    parser.add_argument("--chdir")
    parser.add_argument("--arm", choices=("pi", "aider", "opencode", "qwen-code"))
    parser.add_argument("--work")
    own, command = (argv[:argv.index("--")], argv[argv.index("--") + 1:]) if "--" in argv else (argv, [])
    args = parser.parse_args(own)
    args.command = command
    if args.mode in ("run", "arm") and not command:
        parser.error("no command after --")
    if args.mode in ("arm", "check-arm") and not args.arm or args.mode == "arm" and not args.work:
        parser.error("arm mode needs --arm and --work")
    # A timeout's TERM must still remove the private HOME and stop the child.
    for signum in STOP_SIGNALS:
        signal.signal(signum, stop)
    if args.mode == "backend":
        print(backend())
        return 0
    return {"self-test": self_test, "check-arm": check_arm, "run": run_plain, "arm": run_arm}[args.mode](args)


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except SandboxError as error:
        print(f"gate-d sandbox: {error}", file=sys.stderr)
        sys.exit(REFUSED)
