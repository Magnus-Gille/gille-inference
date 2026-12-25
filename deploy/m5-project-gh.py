#!/usr/bin/env python3
"""Give a hardened project account on the M5 a repo-scoped GitHub login for `gh` (INFER-679).

Usage (owner, on the M5, from a checkout at the merged commit):
  sudo /usr/bin/python3 -I deploy/m5-project-gh.py attach agy mariefred   # token on stdin or hidden prompt
  sudo /usr/bin/python3 -I deploy/m5-project-gh.py status agy mariefred
  sudo /usr/bin/python3 -I deploy/m5-project-gh.py revoke agy mariefred

Invariants:
  - Only a fine-grained token is accepted. Before anything is written it must expire within
    MAX_DAYS, open the project's own repository, and be refused for the owner's other repositories
    (read for private ones, write for public ones), for the owner's account keys and e-mail, and for
    the repository permissions in REFUSED_REPO_PATHS. Permissions without a probe (for example
    Workflows) are the owner's to leave out when creating the token.
  - The token is never printed and never placed in argv or the environment.
  - No process runs as the project account (its guard kills those): the effective uid is dropped
    in-process, and $HOME is walked with O_NOFOLLOW directory descriptors.
"""
import datetime
import getpass
import json
import os
import pwd
import secrets
import stat
import sys
import urllib.error
import urllib.request

API = "https://api.github.com"
MAX_DAYS = 100
TOKEN_PREFIX = "github_pat_"
# (harness, project) -> the only repository the account may reach.
REPOS = {("agy", "mariefred"): "Magnus-Gille/mariefred-lidar"}
# A private repository of the same owner that no project token may open.
FOREIGN_REPO = "Magnus-Gille/grimnir-ops"
# Account permissions: an SSH key added through one of these would reach every repository.
REFUSED_ACCOUNT_PATHS = ("/user/keys", "/user/ssh_signing_keys", "/user/gpg_keys", "/user/emails")
# Repository permissions beyond contents and pull requests.
REFUSED_REPO_PATHS = ("keys", "hooks", "actions/secrets", "actions/variables", "actions/runs", "dependabot/secrets")
# Write requests that can never succeed, so nothing is created: a pull request without fields, and
# a branch at a commit that does not exist.
PULL_PROBE = ("pulls", {})
REF_PROBE = ("git/refs", {"ref": "refs/heads/m5-project-gh-probe", "sha": "deadbeef" * 5})
MAX_PAGES = 20
CFG_DIR = (".config", "gh")
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


class Abort(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None  # never forward the token to another URL


def github(token, path, body=None):
    """GET, or POST when a body is given; return (status, lower-cased headers, parsed body)."""
    method = "GET" if body is None else "POST"
    req = urllib.request.Request(
        API + path,
        method=method,
        data=None if body is None else json.dumps(body).encode(),
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "User-Agent": "m5-project-gh",
        },
    )
    opener = urllib.request.build_opener(NoRedirect)
    try:
        with opener.open(req, timeout=20) as r:
            return r.status, {k.lower(): v for k, v in r.headers.items()}, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as exc:
        headers = {k.lower(): v for k, v in exc.headers.items()}
        # A rate limit can also answer 403, which must not pass for a refused permission.
        if exc.code == 429 or (
            exc.code == 403
            and (
                "retry-after" in headers
                or headers.get("x-ratelimit-remaining") == "0"
                or b"rate limit" in exc.read(65536).lower()
            )
        ):
            raise Abort("GitHub rate limit reached; try again later") from None
        return exc.code, headers, None
    except (urllib.error.URLError, TimeoutError, ValueError) as exc:
        raise Abort(f"GitHub API call {method} {path} failed: {type(exc).__name__}") from None


def public_repos(token, owner, call):
    repos = []
    for page in range(1, MAX_PAGES + 1):
        status, _, rows = call(token, f"/users/{owner}/repos?per_page=100&page={page}")
        if status != 200 or not isinstance(rows, list):
            raise Abort(f"cannot list the public repositories of {owner} (HTTP {status})")
        repos += [r for r in rows if not r.get("private")]
        if len(rows) < 100:
            return repos
    raise Abort(f"{owner} has too many repositories to check")


def check_token(token, repo, call=github, now=None):
    """Prove the token's reach against GitHub; return its expiry date."""
    if not token.startswith(TOKEN_PREFIX) or not token.replace("_", "").isalnum() or not token.isascii():
        raise Abort("not a fine-grained GitHub token (github_pat_...); classic and OAuth tokens reach every repository")
    status, headers, _ = call(token, f"/repos/{repo}")
    if status != 200:
        raise Abort(f"the token cannot open {repo} (HTTP {status}); select exactly that repository")

    raw = headers.get("github-authentication-token-expiration")
    if not raw:
        raise Abort("the token has no expiry date")
    try:
        expires = datetime.date.fromisoformat(raw[:10])
    except ValueError:
        raise Abort("GitHub reported an unreadable expiry date") from None
    today = now or datetime.datetime.now(datetime.timezone.utc).date()
    if (expires - today).days > MAX_DAYS:
        raise Abort(f"the token expires {expires}; at most {MAX_DAYS} days is allowed")

    status, _, _ = call(token, f"/repos/{FOREIGN_REPO}")
    if status != 404:
        raise Abort(f"the token is not limited to {repo} (another private repository answered HTTP {status})")
    status, _, listed = call(token, "/user/repos?visibility=private&per_page=100")
    if status != 200 or not isinstance(listed, list):
        raise Abort(f"cannot list the private repositories the token reaches (HTTP {status})")
    extra = [r for r in listed if r.get("full_name", "").lower() != repo.lower()]
    if extra:
        raise Abort(f"the token reaches {len(extra)} private repositories besides {repo}")

    for (path, body), what in ((PULL_PROBE, "pull requests"), (REF_PROBE, "contents")):
        status, _, _ = call(token, f"/repos/{repo}/{path}", body)
        if status != 422:
            raise Abort(f"the token lacks write access to {what} (HTTP {status})")
    # Every token can read public repositories, so only a refused write shows they are out of reach.
    # A fine-grained token has the same permissions in every selected repository and was just shown
    # to write pull requests, so that one probe is enough. git/refs cannot be used here: GitHub
    # answered 422 to an empty body where the pull request probe was refused (live 2026-12-25).
    # Where pull requests are turned off, that refusal says nothing, so use the impossible branch and
    # refuse the token on any doubt. Archived repositories refuse all writes.
    for other in public_repos(token, repo.split("/")[0], call):
        name = other["full_name"]
        if name.lower() == repo.lower():
            continue
        path, body = REF_PROBE if other.get("has_pull_requests") is False else PULL_PROBE
        status, _, _ = call(token, f"/repos/{name}/{path}", body)
        if status not in (403, 404):
            raise Abort(f"the token may write in {name} (HTTP {status}); select only {repo}")

    for path in REFUSED_ACCOUNT_PATHS + tuple(f"/repos/{repo}/{p}" for p in REFUSED_REPO_PATHS):
        status, _, _ = call(token, path)
        if status not in (403, 404):
            raise Abort(f"the token also opens {path} (HTTP {status}); grant contents and pull requests only")
    return expires


def open_dir(home, uid, create):
    """Open ~/.config/gh without following symlinks; None when it is absent and create is false."""
    fd = os.open(home, DIR_FLAGS)
    try:
        for part in (None, *CFG_DIR):
            if part is not None:
                try:
                    nxt = os.open(part, DIR_FLAGS, dir_fd=fd)
                except FileNotFoundError:
                    if not create:
                        os.close(fd)
                        return None
                    os.mkdir(part, 0o700, dir_fd=fd)
                    nxt = os.open(part, DIR_FLAGS, dir_fd=fd)
                os.close(fd)
                fd = nxt
            if os.fstat(fd).st_uid != uid:
                raise Abort(f"{part or home} is not owned by uid {uid}")
        return fd
    except BaseException:
        try:
            os.close(fd)
        except OSError:
            pass
        raise


def write_file(dir_fd, name, text):
    tmp = f".{name}.{secrets.token_hex(8)}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dir_fd)
    try:
        with os.fdopen(fd, "w") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
    except BaseException:
        os.unlink(tmp, dir_fd=dir_fd)
        raise


def lstat(dir_fd, name):
    try:
        return os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
    except FileNotFoundError:
        return None


def attach(home, uid, token, owner):
    fd = open_dir(home, uid, create=True)
    try:
        # Without a version gh tries to migrate hosts.yml on first use.
        if lstat(fd, "config.yml") is None:
            write_file(fd, "config.yml", 'version: "1"\ngit_protocol: ssh\nprompt: disabled\n')
        write_file(
            fd,
            "hosts.yml",
            "github.com:\n"
            f"    users:\n        {owner}:\n            oauth_token: {token}\n"
            f"    git_protocol: ssh\n    oauth_token: {token}\n    user: {owner}\n",
        )
    finally:
        os.close(fd)


def status_line(home, uid):
    fd = open_dir(home, uid, create=False)
    if fd is None:
        return "gh login: absent"
    try:
        st = lstat(fd, "hosts.yml")
        if st is None:
            return "gh login: absent"
        if not stat.S_ISREG(st.st_mode):
            return "gh login: hosts.yml is not a regular file"
        mtime = datetime.datetime.fromtimestamp(st.st_mtime, datetime.timezone.utc)
        return f"gh login: present (mode {stat.S_IMODE(st.st_mode):o}, written {mtime:%Y-%m-%d})"
    finally:
        os.close(fd)


def revoke(home, uid):
    fd = open_dir(home, uid, create=False)
    if fd is None:
        return False
    try:
        os.unlink("hosts.yml", dir_fd=fd)
        return True
    except FileNotFoundError:
        return False
    finally:
        os.close(fd)


def main(argv):
    if len(argv) != 3 or argv[0] not in ("attach", "status", "revoke"):
        raise Abort("usage: m5-project-gh.py attach|status|revoke <agy|claude> <project>")
    action, harness, project = argv
    repo = REPOS.get((harness, project))
    if repo is None:
        raise Abort(f"{harness}-{project} has no reviewed repository in REPOS")
    if os.geteuid() != 0:
        raise Abort("run with sudo")
    acct = pwd.getpwnam(f"{harness}-{project}")

    token = expires = None
    if action == "attach":
        token = (getpass.getpass("GitHub token (hidden): ") if sys.stdin.isatty() else sys.stdin.read(4096)).strip()
        expires = check_token(token, repo)

    os.setgroups([])
    os.setegid(acct.pw_gid)
    os.seteuid(acct.pw_uid)
    if action == "attach":
        attach(acct.pw_dir, acct.pw_uid, token, repo.split("/")[0])
        print(f"gh for {acct.pw_name} now reaches {repo} only; the token expires {expires}")
    elif action == "status":
        print(status_line(acct.pw_dir, acct.pw_uid))
    else:
        print("gh login removed" if revoke(acct.pw_dir, acct.pw_uid) else "gh login: already absent")
        print("Now delete the token itself: https://github.com/settings/personal-access-tokens")


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except (Abort, OSError, KeyError) as exc:
        sys.exit(f"ABORT: {exc}")
