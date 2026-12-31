import importlib.util
import json
from pathlib import Path
import re
import struct
import subprocess
import sys
import tempfile
import unittest

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPT_PATH = REPO_ROOT / "scripts" / "loom-constraint-vocabulary.py"


def load_module():
    spec = importlib.util.spec_from_file_location("loom_constraint_vocabulary", SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


MOD = load_module()


def decode_table_texts(table: bytes, token_count: int) -> list[bytes]:
    offset_count = token_count + 1
    offsets = struct.unpack(f"<{offset_count}i", table[: offset_count * 4])
    padding = table[offset_count * 4 : offset_count * 4 + 8]
    assert padding == bytes(8), f"expected 8 zero padding bytes, got {padding!r}"
    data = table[offset_count * 4 + 8 :]
    assert len(data) == offsets[-1]
    return [data[offsets[i] : offsets[i + 1]] for i in range(token_count)]


def glimmer_tokenizer(extra_added=None, extra_vocab=None):
    added = [
        {"id": 10, "content": "<|begin_of_text|>"},
        {"id": 11, "content": "<|end_of_text|>"},
        {"id": 12, "content": "<|eom|>"},
        {"id": 13, "content": "<|eot|>"},
        {"id": 14, "content": "<|start|>"},
        {"id": 15, "content": "<|message|>"},
        {"id": 16, "content": "<|reserved_0|>"},
    ]
    if extra_added:
        added.extend(extra_added)
    vocab = {
        "a": 0,
        "ý": 1,  # 0xfd
        "þ": 2,  # 0xfe
        "ÿ": 3,  # 0xff
        "Ċb": 4,  # \nb
        "aý": 5,  # multi-byte token containing 0xfd
    }
    if extra_vocab:
        vocab.update(extra_vocab)
    return {"added_tokens": added, "model": {"vocab": vocab}}


class LoomConstraintVocabularyTests(unittest.TestCase):
    def test_qwen4_default_preserves_header_func_and_bytes(self):
        tokenizer = {
            "added_tokens": [
                {"id": 4},  # intentionally omits "content" (tests/loom-canary.test.ts compat)
                {"id": 5, "content": "<|im_end|>"},
            ],
            "model": {"vocab": {"a": 0, "ÿ": 1, "þ": 2, "Ċb": 3}},
        }
        table, offset_count, data_len, loom_text = MOD.build_vocabulary(tokenizer)
        self.assertEqual(offset_count, 7)
        self.assertEqual(data_len, len(b"a\xff\xfe\nb"))
        self.assertTrue(loom_text.startswith(MOD.HEADER))
        self.assertIn("248,078", loom_text)
        self.assertIn("constraint_vocabulary.py", loom_text)
        self.assertIn("func.def public @qwen38_constraint_vocabulary() -> (buffer)", loom_text)
        self.assertIn(f'global.rodata.def @constraint_vocabulary_bytes = bytes("{table.hex()}")\n', loom_text)
        self.assertEqual(
            decode_table_texts(table, 6),
            [b"a", b"\xff", b"\xfe", b"\nb", b"", b""],
        )

    def test_qwen4_tool_call_maps_sentinels_and_strips_raw_bytes(self):
        tokenizer = {
            "added_tokens": [
                {"id": 4, "content": "<tool_call>"},
                {"id": 5, "content": "</tool_call>"},
                {"id": 6, "content": "<|im_end|>"},
            ],
            "model": {"vocab": {"a": 0, "ÿ": 1, "þ": 2, "Ċb": 3}},
        }
        table, offset_count, _data_len, loom_text = MOD.build_vocabulary(
            tokenizer, profile="qwen4", tool_call=True
        )
        self.assertEqual(offset_count, 8)
        self.assertIn("@qwen38_constraint_vocabulary", loom_text)
        self.assertEqual(
            decode_table_texts(table, 7),
            [b"a", b"", b"", b"\nb", b"\xff", b"\xfe", b""],
        )

    def test_qwen4_tool_call_missing_tokens_fails_closed(self):
        for omitted in ("<tool_call>", "</tool_call>"):
            added = [
                {"id": 4, "content": tok}
                for tok in ("<tool_call>", "</tool_call>")
                if tok != omitted
            ]
            tokenizer = {"added_tokens": added, "model": {"vocab": {"a": 0}}}
            with self.assertRaises(SystemExit):
                MOD.build_vocabulary(tokenizer, profile="qwen4", tool_call=True)

    def test_glimmer15_json_mode(self):
        tokenizer = glimmer_tokenizer()
        table, offset_count, _data_len, loom_text = MOD.build_vocabulary(
            tokenizer, profile="glimmer15", tool_call=False
        )
        self.assertEqual(offset_count, 18)  # max id 16 -> 17 tokens -> 18 offsets
        self.assertIn(f"Text of every Glimmer 1.5 token: {offset_count:,} little-endian i32 byte offsets", loom_text)
        self.assertIn("loom-constraint-vocabulary.py", loom_text)
        self.assertIn("func.def public @glimmer15_constraint_vocabulary() -> (buffer)", loom_text)
        texts = decode_table_texts(table, 17)
        self.assertEqual(texts[0], b"a")
        self.assertEqual(texts[1], b"\xfd")
        self.assertEqual(texts[2], b"\xfe")
        self.assertEqual(texts[3], b"\xff")
        self.assertEqual(texts[4], b"\nb")
        self.assertEqual(texts[5], b"a\xfd")
        for idx in range(10, 17):
            self.assertEqual(texts[idx], b"")

    def test_glimmer15_missing_required_control_token_fails_closed(self):
        required = (
            "<|begin_of_text|>",
            "<|end_of_text|>",
            "<|eom|>",
            "<|eot|>",
            "<|start|>",
            "<|message|>",
        )
        for omitted in required:
            tokenizer = glimmer_tokenizer()
            tokenizer["added_tokens"] = [
                t for t in tokenizer["added_tokens"] if t.get("content") != omitted
            ]
            for tc in (False, True):
                with self.assertRaises(SystemExit):
                    MOD.build_vocabulary(tokenizer, profile="glimmer15", tool_call=tc)

    def test_glimmer15_tool_call_mode_and_binary_layout(self):
        tokenizer = glimmer_tokenizer()
        table, offset_count, data_len, loom_text = MOD.build_vocabulary(
            tokenizer, profile="glimmer15", tool_call=True
        )
        self.assertEqual(offset_count, 18)
        self.assertIn("@glimmer15_constraint_vocabulary", loom_text)
        # Verify exact binary layout: 18 * 4 bytes offsets + 8 zero bytes + data_len bytes
        self.assertEqual(len(table), offset_count * 4 + 8 + data_len)
        texts = decode_table_texts(table, 17)
        self.assertEqual(texts[0], b"a")
        # Regular vocab tokens containing 0xfd, 0xfe, or 0xff (including multi-byte) are stripped.
        self.assertEqual(texts[1], b"")
        self.assertEqual(texts[2], b"")
        self.assertEqual(texts[3], b"")
        self.assertEqual(texts[4], b"\nb")
        self.assertEqual(texts[5], b"")
        # Control tokens: only <|start|>, <|message|>, <|eom|> get sentinel bytes.
        self.assertEqual(texts[10], b"")  # <|begin_of_text|>
        self.assertEqual(texts[11], b"")  # <|end_of_text|>
        self.assertEqual(texts[12], b"\xfd")  # <|eom|>
        self.assertEqual(texts[13], b"")  # <|eot|>
        self.assertEqual(texts[14], b"\xff")  # <|start|>
        self.assertEqual(texts[15], b"\xfe")  # <|message|>
        self.assertEqual(texts[16], b"")  # <|reserved_0|>

    def test_glimmer15_mapped_tokens_must_come_from_added_tokens_not_vocab(self):
        tokenizer = glimmer_tokenizer()
        tokenizer["added_tokens"] = [
            t for t in tokenizer["added_tokens"] if t.get("content") != "<|start|>"
        ]
        tokenizer["model"]["vocab"]["<|start|>"] = 14
        with self.assertRaises(SystemExit):
            MOD.build_vocabulary(tokenizer, profile="glimmer15", tool_call=True)

    def test_fail_closed_validation_errors(self):
        # Unknown profile
        with self.assertRaises(SystemExit):
            MOD.build_vocabulary(glimmer_tokenizer(), profile="unknown")

        # Duplicate/conflicting ID for required token (same content, different IDs)
        dup = glimmer_tokenizer(extra_added=[{"id": 99, "content": "<|start|>"}])
        with self.assertRaises(SystemExit):
            MOD.build_vocabulary(dup, profile="glimmer15", tool_call=True)

        # Duplicate token_id across distinct needed tokens (P1 regression)
        # (a) glimmer15 <|start|> and <|message|> sharing id 14
        col_a = glimmer_tokenizer()
        for entry in col_a["added_tokens"]:
            if entry.get("content") == "<|message|>":
                entry["id"] = 14
        with self.assertRaises(SystemExit):
            MOD.build_vocabulary(col_a, profile="glimmer15", tool_call=True)

        # (b) glimmer15 <|eot|> and <|start|> sharing id 14
        col_b = glimmer_tokenizer()
        for entry in col_b["added_tokens"]:
            if entry.get("content") == "<|eot|>":
                entry["id"] = 14
        with self.assertRaises(SystemExit):
            MOD.build_vocabulary(col_b, profile="glimmer15", tool_call=True)

        # (c) qwen4 <tool_call> and </tool_call> sharing id 10
        col_c = {
            "added_tokens": [
                {"id": 10, "content": "<tool_call>"},
                {"id": 10, "content": "</tool_call>"},
            ],
            "model": {"vocab": {"a": 0}},
        }
        with self.assertRaises(SystemExit):
            MOD.build_vocabulary(col_c, profile="qwen4", tool_call=True)

        # Missing added_tokens key in qwen4 JSON mode fails closed
        with self.assertRaises(SystemExit):
            MOD.build_vocabulary({"model": {"vocab": {"a": 0}}}, profile="qwen4")

        # Non-dict added_tokens entry and entry missing "id" fail closed with SystemExit
        with self.assertRaises(SystemExit):
            MOD.build_vocabulary({"added_tokens": ["bad"], "model": {"vocab": {"a": 0}}}, profile="qwen4")
        with self.assertRaises(SystemExit):
            MOD.build_vocabulary({"added_tokens": [{"content": "x"}], "model": {"vocab": {"a": 0}}}, profile="qwen4")

        # Non-byte-level character in model.vocab fails closed with SystemExit (not KeyError)
        with self.assertRaises(SystemExit):
            MOD.build_vocabulary({"added_tokens": [], "model": {"vocab": {"\u2603": 0}}}, profile="qwen4")

        # Negative token ID in added_tokens
        neg_added = {"added_tokens": [{"id": -1, "content": "<tool_call>"}], "model": {"vocab": {"a": 0}}}
        with self.assertRaises(SystemExit):
            MOD.build_vocabulary(neg_added, profile="qwen4")

        # Negative token ID in vocab
        neg_vocab = {"added_tokens": [], "model": {"vocab": {"a": -2}}}
        with self.assertRaises(SystemExit):
            MOD.build_vocabulary(neg_vocab, profile="qwen4")

        # Empty tokenizer
        with self.assertRaises(SystemExit):
            MOD.build_vocabulary({"added_tokens": [], "model": {"vocab": {}}}, profile="qwen4")

        # Duplicate sentinel byte
        with self.assertRaises(SystemExit):
            MOD.validate_sentinels({"<a>": b"\xff", "<b>": b"\xff"})

        # Sentinel byte < 0xF5
        with self.assertRaises(SystemExit):
            MOD.validate_sentinels({"<a>": b"\xf4"})

        # Multi-byte sentinel
        with self.assertRaises(SystemExit):
            MOD.validate_sentinels({"<a>": b"\xff\xfe"})

    def test_determinism(self):
        tokenizer = glimmer_tokenizer()
        first = MOD.build_vocabulary(tokenizer, profile="glimmer15", tool_call=True)
        second = MOD.build_vocabulary(tokenizer, profile="glimmer15", tool_call=True)
        self.assertEqual(first, second)

    def test_cli_smoke_both_profiles_and_unknown_flag(self):
        with tempfile.TemporaryDirectory(prefix="loom-vocab-test-") as tmp:
            tmp_path = Path(tmp)
            qwen_tok = tmp_path / "qwen.json"
            qwen_out = tmp_path / "qwen.loom"
            qwen_tok.write_text(
                json.dumps(
                    {
                        "added_tokens": [
                            {"id": 2, "content": "<tool_call>"},
                            {"id": 3, "content": "</tool_call>"},
                        ],
                        "model": {"vocab": {"a": 0, "ÿ": 1}},
                    }
                ),
                encoding="utf-8",
            )
            res = subprocess.run(
                [sys.executable, "-I", str(SCRIPT_PATH), str(qwen_tok), str(qwen_out), "--tool-call"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(res.stderr, "")
            self.assertIn("@qwen38_constraint_vocabulary", qwen_out.read_text(encoding="utf-8"))

            glimmer_tok = tmp_path / "glimmer.json"
            glimmer_out = tmp_path / "glimmer.loom"
            glimmer_tok.write_text(json.dumps(glimmer_tokenizer()), encoding="utf-8")
            res2 = subprocess.run(
                [
                    sys.executable,
                    "-I",
                    str(SCRIPT_PATH),
                    str(glimmer_tok),
                    str(glimmer_out),
                    "--profile",
                    "glimmer15",
                    "--tool-call",
                ],
                capture_output=True,
                text=True,
            )
            self.assertEqual(res2.returncode, 0, res2.stderr)
            self.assertEqual(res2.stderr, "")
            loom_text = glimmer_out.read_text(encoding="utf-8")
            self.assertIn("@glimmer15_constraint_vocabulary", loom_text)
            self.assertIsNotNone(re.search(r'bytes\("[0-9a-f]+"\)', loom_text))

            # Unknown CLI flag fails closed with exit code 2
            res_bad = subprocess.run(
                [sys.executable, "-I", str(SCRIPT_PATH), str(glimmer_tok), str(glimmer_out), "--bogus"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(res_bad.returncode, 2)

            # Unknown --profile fails closed with exit code 2
            res_prof = subprocess.run(
                [sys.executable, "-I", str(SCRIPT_PATH), str(glimmer_tok), str(glimmer_out), "--profile", "other"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(res_prof.returncode, 2)


if __name__ == "__main__":
    unittest.main()
