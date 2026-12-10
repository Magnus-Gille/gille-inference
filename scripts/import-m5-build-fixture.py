#!/usr/bin/python3 -I
"""Owner-attended import of one pinned, read-only build fixture (INFER-571).

Run as root from the root-owned payload that deploy-m5-build.sh stages; never from a
worktree the build account or another project can write. It copies the files of one
fixture named in the worker's FIXTURES manifest from a source directory into
/var/lib/gille-build-fixtures/<id>/ as root:gille-build 0640 (directories 0750),
hashing exactly the bytes it writes. Nothing is installed unless every file matches
its pinned SHA-256. It never replaces an existing fixture, starts a job, touches the
network, or changes a service.

    sudo python3 -I <payload>/scripts/import-m5-build-fixture.py sou40-v1 /path/to/bundle
"""
import grp
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import stat
import sys
import tempfile

PAYLOAD = Path(__file__).resolve().parent


def load_worker():
    spec = importlib.util.spec_from_file_location('m5_build_worker', PAYLOAD / 'm5-build-worker.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def fail(message):
    print('ERROR: ' + message, file=sys.stderr)
    return 1


def copy_pinned(source_dir, name, target_dir, uid, gid, limit):
    """Copy one file, hashing the bytes written; the source is never trusted after reading."""
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=source_dir)
    with os.fdopen(fd, 'rb') as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= limit:
            raise ValueError(name + ' must be a non-empty regular file within the size limit')
        out = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=target_dir)
        with os.fdopen(out, 'wb') as target:
            checksum = hashlib.sha256()
            written = 0
            while True:
                block = source.read(1024 * 1024)
                if not block:
                    break
                written += len(block)
                if written > limit:
                    raise ValueError(name + ' grew beyond the size limit while copying')
                checksum.update(block)
                target.write(block)
            target.flush()
            os.fchown(target.fileno(), uid, gid)
            os.fchmod(target.fileno(), 0o640)
            os.fsync(target.fileno())
    return checksum.hexdigest()


class ImportRefused(Exception):
    pass


def import_fixture(worker, fixture_id, source, root, uid, gid):
    """Install one pinned fixture under root/<id>, owned uid:gid, or install nothing."""
    manifest = worker.FIXTURES.get(fixture_id)
    if manifest is None:
        raise ImportRefused('unknown fixture; add it to FIXTURES in a reviewed release first')
    if not root.exists():
        root.mkdir(mode=0o750)
        os.chown(root, uid, gid)
        root.chmod(0o750)
    info = root.lstat()
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != uid or info.st_gid != gid
            or stat.S_IMODE(info.st_mode) != 0o750):
        raise ImportRefused(str(root) + ' must be an owner-controlled 0750 directory of the build group')
    target = root / fixture_id
    if target.exists() or target.is_symlink():
        raise ImportRefused('fixture already imported; removing or replacing it is a separate approved step')
    staging = Path(tempfile.mkdtemp(prefix='.import-', dir=root))
    try:
        source_dir = os.open(source, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        staging_dir = os.open(staging, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            for name in sorted(manifest):
                digest = copy_pinned(source_dir, name, staging_dir, uid, gid, worker.MAX_FIXTURE_FILE)
                if digest != manifest[name]:
                    raise ValueError(name + ' does not match its pinned SHA-256')
            os.fsync(staging_dir)
        finally:
            os.close(source_dir)
            os.close(staging_dir)
        os.chown(staging, uid, gid)
        staging.chmod(0o750)
        os.rename(staging, target)
    except (OSError, ValueError) as error:
        shutil.rmtree(staging, ignore_errors=True)
        raise ImportRefused('import refused, nothing installed: ' + str(error)) from error
    try:
        return worker.verify_fixture(fixture_id, root=root, owner=uid)
    except worker.BuildError as error:
        raise ImportRefused('imported fixture failed the worker check: ' + str(error)) from error


def main(argv):
    if len(argv) != 3:
        print(__doc__, file=sys.stderr)
        return 2
    fixture_id, source = argv[1], argv[2]
    if os.geteuid() != 0:
        return fail('run as root in an owner-attended session')
    worker = load_worker()
    try:
        gid = grp.getgrnam(worker.USER).gr_gid
    except KeyError:
        return fail('the dedicated build group does not exist')
    os.umask(0o077)
    try:
        digests = import_fixture(worker, fixture_id, source, worker.FIXTURE_ROOT, 0, gid)
    except ImportRefused as error:
        return fail(str(error))
    print(json.dumps({'fixture': fixture_id, 'path': str(worker.FIXTURE_ROOT / fixture_id),
                      'sha256': digests}, sort_keys=True))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
