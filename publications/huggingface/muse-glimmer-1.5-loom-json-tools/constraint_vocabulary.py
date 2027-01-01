#!/usr/bin/env python3
"""Writes the token text table that output constraints use.

Usage: constraint_vocabulary.py tokenizer.json constraint_vocabulary.loom [--profile {qwen4,glimmer15}] [--tool-call]

Reads a Hugging Face byte-level BPE tokenizer. Added (control) tokens get no
text, so a constrained answer can never select them as content. With --tool-call
the profile's tool-call control tokens get sentinel bytes >= 0xf5, which are in
no UTF-8 text and which compiler/src/tool-call-constraint.ts uses for them. No
other token keeps those bytes.
"""

import argparse
import json
import struct
from typing import Any

HEADER = """\
// Text of every Qwen4 token: 248,078 little-endian i32 byte offsets, eight bytes
// of padding, then the bytes. Control tokens have no text. Generated from the
// package tokenizer by constraint_vocabulary.py.
"""

TOOL_CALL_BYTES = {"<tool_call>": b"\xff", "</tool_call>": b"\xfe"}

PROFILES: dict[str, dict[str, Any]] = {
    "qwen4": {
        "required_tokens": (),
        "tool_call_bytes": TOOL_CALL_BYTES,
        "func_name": "qwen38_constraint_vocabulary",
        "header": lambda _offset_count: HEADER,
    },
    "glimmer15": {
        "required_tokens": (
            "<|begin_of_text|>",
            "<|end_of_text|>",
            "<|eom|>",
            "<|eot|>",
            "<|start|>",
            "<|message|>",
        ),
        "tool_call_bytes": {
            "<|start|>": b"\xff",
            "<|message|>": b"\xfe",
            "<|eom|>": b"\xfd",
        },
        "func_name": "glimmer15_constraint_vocabulary",
        "header": lambda offset_count: (
            f"// Text of every Glimmer 1.5 token: {offset_count:,} little-endian i32 byte offsets, eight bytes\n"
            "// of padding, then the bytes. Control tokens have no text. Generated from the\n"
            "// package tokenizer by loom-constraint-vocabulary.py.\n"
        ),
    },
}


def byte_alphabet() -> dict[str, int]:
    """Returns the byte that each character of a byte-level vocabulary stands for."""
    plain = [*range(33, 127), *range(161, 173), *range(174, 256)]
    shifted = [b for b in range(256) if b not in plain]
    alphabet = {chr(b): b for b in plain}
    alphabet.update({chr(256 + i): b for i, b in enumerate(shifted)})
    return alphabet


def validate_sentinels(tool_call_bytes: dict[str, bytes]) -> None:
    """Ensures every tool-call sentinel is a unique single byte >= 0xF5 (invalid in UTF-8)."""
    seen: set[int] = set()
    for token, value in tool_call_bytes.items():
        if not isinstance(value, (bytes, bytearray)) or len(value) != 1:
            raise SystemExit(f"sentinel for {token!r} must be a single byte, got {value!r}")
        byte_val = value[0]
        if byte_val < 0xF5:
            raise SystemExit(f"sentinel byte for {token!r} must be >= 0xF5, got 0x{byte_val:02x}")
        if byte_val in seen:
            raise SystemExit(f"duplicate sentinel byte 0x{byte_val:02x} for {token!r}")
        seen.add(byte_val)


def _check_token_id(token_id: Any, source: str) -> int:
    if not isinstance(token_id, int) or isinstance(token_id, bool) or token_id < 0:
        raise SystemExit(f"invalid token id {token_id!r} in {source}")
    return token_id


def build_vocabulary(
    tokenizer: dict[str, Any],
    profile: str = "qwen4",
    tool_call: bool = False,
) -> tuple[bytes, int, int, str]:
    """Builds the binary offset table and .loom module text for a tokenizer and profile."""
    if profile not in PROFILES:
        raise SystemExit(f"unknown profile: {profile!r}")
    spec = PROFILES[profile]
    tool_call_bytes: dict[str, bytes] = spec["tool_call_bytes"]
    validate_sentinels(tool_call_bytes)

    if not isinstance(tokenizer, dict):
        raise SystemExit("tokenizer must be a JSON object")
    if "added_tokens" not in tokenizer or not isinstance(tokenizer["added_tokens"], list):
        raise SystemExit("tokenizer must contain an 'added_tokens' list")
    model_obj = tokenizer.get("model")
    if not isinstance(model_obj, dict) or "vocab" not in model_obj or not isinstance(model_obj["vocab"], dict):
        raise SystemExit("tokenizer must contain a 'model.vocab' object")

    added_tokens = tokenizer["added_tokens"]
    vocab = model_obj["vocab"]

    added: set[int] = set()
    required_tokens: tuple[str, ...] = spec["required_tokens"]
    needed: set[str] = set(required_tokens) | (set(tool_call_bytes) if tool_call else set())
    found: dict[str, int] = {}
    found_ids: dict[int, str] = {}

    for entry in added_tokens:
        if not isinstance(entry, dict) or "id" not in entry:
            raise SystemExit(f"invalid added_tokens entry: {entry!r}")
        token_id = _check_token_id(entry["id"], "added_tokens")
        added.add(token_id)
        content = entry.get("content")
        if content in needed:
            if content in found:
                raise SystemExit(
                    f"duplicate added_tokens entry for {content!r} (ids {found[content]} and {token_id})"
                )
            if token_id in found_ids:
                raise SystemExit(
                    f"conflicting added_tokens id {token_id} for {found_ids[token_id]!r} and {content!r}"
                )
            found[content] = token_id
            found_ids[token_id] = content

    missing_required = [token for token in required_tokens if token not in found]
    if missing_required:
        raise SystemExit(
            f"tokenizer lacks required {profile} control token(s): {', '.join(missing_required)}"
        )

    if tool_call:
        missing_tool_call = [token for token in tool_call_bytes if token not in found]
        if missing_tool_call:
            raise SystemExit(
                f"the tokenizer lacks the tool call tokens: {', '.join(missing_tool_call)}"
            )

    alphabet = byte_alphabet()
    text: dict[int, bytes] = {}
    for piece, i in vocab.items():
        if not isinstance(piece, str):
            raise SystemExit(f"invalid model.vocab token key: {piece!r}")
        token_id = _check_token_id(i, "model.vocab")
        if token_id not in added:
            try:
                text[token_id] = bytes(alphabet[c] for c in piece)
            except KeyError as exc:
                raise SystemExit(
                    f"non-byte-level character {exc.args[0]!r} in model.vocab token {piece!r}"
                ) from None

    if tool_call:
        strip = {b[0] for b in tool_call_bytes.values()}
        # A byte-level vocabulary has a token for every byte, but these sentinels are never text.
        text = {i: piece for i, piece in text.items() if not (strip & set(piece))}
        text.update({found[tag]: value for tag, value in tool_call_bytes.items()})

    if not text and not added:
        raise SystemExit("tokenizer contains no tokens")

    max_id = max(max(text, default=-1), max(added, default=-1))
    offsets, data = [0], bytearray()
    for i in range(max_id + 1):
        data += text.get(i, b"")
        offsets.append(len(data))

    table = struct.pack(f"<{len(offsets)}i", *offsets) + bytes(8) + bytes(data)
    header = spec["header"](len(offsets))
    trailer = (
        f"\nfunc.def public @{spec['func_name']}() -> (buffer) {{\n"
        "  %value = global.load @constraint_vocabulary_bytes : buffer\n"
        "  func.return %value : buffer\n"
        "}\n"
    )
    loom_text = (
        header
        + f'global.rodata.def @constraint_vocabulary_bytes = bytes("{table.hex()}")\n'
        + trailer
    )
    return table, len(offsets), len(data), loom_text


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        description="Write the token text table that Loom output constraints use.",
    )
    parser.add_argument("tokenizer", help="Path to Hugging Face tokenizer.json")
    parser.add_argument("output", help="Path to output .loom file")
    parser.add_argument(
        "--profile",
        choices=("qwen4", "glimmer15"),
        default="qwen4",
        help="Tokenizer profile (default: qwen4)",
    )
    parser.add_argument(
        "--tool-call",
        action="store_true",
        help="Map tool-call control tokens to sentinel bytes",
    )
    args = parser.parse_args(argv)

    with open(args.tokenizer, encoding="utf-8") as file:
        tokenizer = json.load(file)
    _table, offset_count, data_len, loom_text = build_vocabulary(
        tokenizer,
        profile=args.profile,
        tool_call=args.tool_call,
    )
    print(offset_count, "offsets,", data_len, "bytes")
    with open(args.output, "w", encoding="utf-8") as file:
        file.write(loom_text)


if __name__ == "__main__":
    main()
