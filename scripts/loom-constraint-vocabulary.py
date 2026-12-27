"""Writes the token text table that output constraints use.

Usage: constraint_vocabulary.py tokenizer.json constraint_vocabulary.loom [--tool-call]

Reads a Hugging Face byte-level BPE tokenizer. Added (control) tokens get no
text, so a constrained answer can never select them as content. With --tool-call
the tokens <tool_call> and </tool_call> get the bytes 0xff and 0xfe, which are in
no UTF-8 text and which src/homeserver/tool-call-constraint.ts uses for them. No
other token keeps those bytes.
"""

import json
import struct
import sys

HEADER = """\
// Text of every Qwen4 token: 248,078 little-endian i32 byte offsets, eight bytes
// of padding, then the bytes. Control tokens have no text. Generated from the
// package tokenizer by constraint_vocabulary.py.
"""

TOOL_CALL_BYTES = {"<tool_call>": b"\xff", "</tool_call>": b"\xfe"}

TRAILER = """
func.def public @qwen38_constraint_vocabulary() -> (buffer) {
  %value = global.load @constraint_vocabulary_bytes : buffer
  func.return %value : buffer
}
"""


def byte_alphabet():
    """Returns the byte that each character of a byte-level vocabulary stands for."""
    plain = [*range(33, 127), *range(161, 173), *range(174, 256)]
    shifted = [b for b in range(256) if b not in plain]
    alphabet = {chr(b): b for b in plain}
    alphabet.update({chr(256 + i): b for i, b in enumerate(shifted)})
    return alphabet


def main():
    with open(sys.argv[1], encoding="utf-8") as file:
        tokenizer = json.load(file)
    alphabet = byte_alphabet()
    added = {token["id"] for token in tokenizer["added_tokens"]}
    text = {
        i: bytes(alphabet[c] for c in piece)
        for piece, i in tokenizer["model"]["vocab"].items()
        if i not in added
    }
    if "--tool-call" in sys.argv[3:]:
        tags = {t["content"]: t["id"] for t in tokenizer["added_tokens"] if t["content"] in TOOL_CALL_BYTES}
        if len(tags) != len(TOOL_CALL_BYTES):
            raise SystemExit("the tokenizer lacks the tool call tokens")
        # A byte-level vocabulary has a token for every byte, but these two are never text.
        text = {i: piece for i, piece in text.items() if not {0xFF, 0xFE} & set(piece)}
        text.update({tags[tag]: value for tag, value in TOOL_CALL_BYTES.items()})
    offsets, data = [0], bytearray()
    for i in range(max(max(text), max(added)) + 1):
        data += text.get(i, b"")
        offsets.append(len(data))
    print(len(offsets), "offsets,", len(data), "bytes")
    table = struct.pack(f"<{len(offsets)}i", *offsets) + bytes(8) + bytes(data)
    with open(sys.argv[2], "w", encoding="utf-8") as file:
        file.write(HEADER)
        file.write(f'global.rodata.def @constraint_vocabulary_bytes = bytes("{table.hex()}")\n')
        file.write(TRAILER)


if __name__ == "__main__":
    main()
