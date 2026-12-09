#!/usr/bin/env python3
"""Verify the public inputs for the first SagaScript CPU benchmark (INFER-571)."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import stat


MAX_BYTES = 160 * 1024 * 1024
FILES = {
    "SoU40.mp3": "2cba7817151c53038413bfd8eb502374720685b6d2f0deb3a0c0ab93b0c5ace6",
    "SoU40.wav": "8ea81aa242e3161abf862028760a87f715e91fa9c00ea014396cb11772b70065",
    "SoU40.rttm": "cd82b9781d33b390ba3bfed5503ae3529aa0d24c2dc04f6cfb86bb219e527370",
    "kb-whisper-base-q5_0.bin": "aead29b356bca8840e72a8dc2286e2d69e6702639751a1e60cb3c8eacefec546",
    "pyannote-segmentation-3.0.onnx": "220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079",
    "wespeaker-resnet34-lm.onnx": "7bb2f06e9df17cdf1ef14ee8a15ab08ed28e8d0ef5054ee135741560df2ec068",
    "eval_der.py": "2c24fa439f71a8988e4f6755b775a8880a1c9d7997eea59705cabb6edee611ee",
}


def file_sha256(directory, name):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(name, flags, dir_fd=directory), "rb") as source:
        before = os.fstat(source.fileno())
        if not stat.S_ISREG(before.st_mode) or not 0 < before.st_size <= MAX_BYTES:
            raise ValueError(f"{name} must be a non-empty, bounded regular file")
        checksum = hashlib.sha256()
        unread = before.st_size
        while unread:
            block = source.read(min(unread, 1024 * 1024))
            if not block:
                raise ValueError(f"{name} shrank during verification")
            checksum.update(block)
            unread -= len(block)
        after = os.fstat(source.fileno())
        if (before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (
            after.st_size, after.st_mtime_ns, after.st_ctime_ns
        ):
            raise ValueError(f"{name} changed during verification")
        return checksum.hexdigest()


def verify(bundle):
    directory = os.open(bundle, os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY)
    try:
        actual = {}
        for name, expected in FILES.items():
            digest = file_sha256(directory, name)
            if digest != expected:
                raise ValueError(f"{name} does not match the pinned SHA-256")
            actual[name] = digest
    finally:
        os.close(directory)
    return {"fixture": "SoU40", "profile": "sv-kb-whisper-base-diarization", "sha256": actual}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bundle", type=Path)
    args = parser.parse_args()
    try:
        receipt = verify(args.bundle)
    except (OSError, ValueError) as error:
        parser.exit(1, f"Input verification failed: {error}\n")
    print(json.dumps(receipt, sort_keys=True))


if __name__ == "__main__":
    main()
