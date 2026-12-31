#!/usr/bin/env python3
"""Deterministically patch upstream Glimmer 1.5 llm.loom with INFER-790 constraint hooks.

Usage: loom-patch-glimmer-llm.py <upstream-llm.loom> <output-llm.loom>
"""
from __future__ import annotations

import hashlib
import sys
from pathlib import Path

UPSTREAM_SHA256 = "411a6b9d0f6ca6ab568d996229ec65c04f4835a92c0a5f70c864de672519e165"

DECLS_ANCHOR = "command.def public @llm_advance() launch("
DECLS_INSERT = """func.decl readonly @glimmer15_constrained(%metadata: buffer) -> (i1)

kernel.decl @g_constraint_states_advance(%spans: index) launch(%spans_arg: index, %metadata: buffer, %states: buffer)

kernel.decl @g_constraint_states_verify(%live: index) launch(%spans_arg: index, %rows_arg: index, %tokens_arg: index, %metadata: buffer, %ids: buffer, %tree: buffer, %states: buffer)

kernel.decl @g_constraint_mask(%live_rows: index) launch(%rows_arg: index, %metadata: buffer, %states: buffer, %logits: buffer)

kernel.decl @g_constraint_commit_advance(%spans: index) launch(%spans_arg: index, %metadata: buffer, %outputs: buffer)

kernel.decl @g_constraint_commit_verify(%spans: index) launch(%spans_arg: index, %metadata: buffer, %results: buffer)

"""

ADVANCE_OLD = """  kernel.launch @g_hist_penalize[%spans](%spans, %t, %metadata, %tokens, %origins, %arena, %logits) : [index](index, index, buffer, buffer, buffer, buffer, buffer)
  kernel.launch @g_head_topk[%spans](%spans, %metadata, %logits, %partials) : [index](index, buffer, buffer, buffer)
  kernel.launch @g_head_select[%spans](%spans, %metadata, %partials, %logits, %outputs) : [index](index, buffer, buffer, buffer, buffer)"""

ADVANCE_NEW = """  kernel.launch @g_hist_penalize[%spans](%spans, %t, %metadata, %tokens, %origins, %arena, %logits) : [index](index, index, buffer, buffer, buffer, buffer, buffer)
  %cstate_b = index.constant 144 : offset
  %cstate_sz = index.scale %spans, %cstate_b : index, offset -> offset
  %cstates = buffer.alloca<global> align(256) %cstate_sz : buffer
  %c_no_rows = index.constant 0 : index
  %c_adv0 = func.call readonly @glimmer15_constrained(%metadata) : (buffer) -> (i1)
  %c_adv_spans0 = scf.select %c_adv0, %spans, %c_no_rows : index
  kernel.launch @g_constraint_states_advance[%c_adv_spans0](%spans, %metadata, %cstates) : [index](index, buffer, buffer)
  %c_adv1 = func.call readonly @glimmer15_constrained(%metadata) : (buffer) -> (i1)
  %c_adv_spans1 = scf.select %c_adv1, %spans, %c_no_rows : index
  kernel.launch @g_constraint_mask[%c_adv_spans1](%spans, %metadata, %cstates, %logits) : [index](index, buffer, buffer, buffer)
  kernel.launch @g_head_topk[%spans](%spans, %metadata, %logits, %partials) : [index](index, buffer, buffer, buffer)
  kernel.launch @g_head_select[%spans](%spans, %metadata, %partials, %logits, %outputs) : [index](index, buffer, buffer, buffer, buffer)
  %c_adv2 = func.call readonly @glimmer15_constrained(%metadata) : (buffer) -> (i1)
  %c_adv_spans2 = scf.select %c_adv2, %spans, %c_no_rows : index
  kernel.launch @g_constraint_commit_advance[%c_adv_spans2](%spans, %metadata, %outputs) : [index](index, buffer, buffer)"""

VERIFY_OLD = """  kernel.launch @g_hist[%spans](%spans, %t, %metadata, %tokens, %origins, %arena) : [index](index, index, buffer, buffer, buffer, buffer)
  kernel.launch @g_penalize[%rows](%rows, %rows_meta, %origins, %arena, %vlogits) : [index](index, buffer, buffer, buffer, buffer)
  kernel.launch @g_head_topk[%rows](%rows, %rows_meta, %vlogits, %vpartials) : [index](index, buffer, buffer, buffer)
  kernel.launch @g_head_select[%rows](%rows, %rows_meta, %vpartials, %vlogits, %predictions) : [index](index, buffer, buffer, buffer, buffer)
  kernel.launch @g_spec_accept(%spans, %rows, %t, %metadata, %tokens, %predictions, %results, %committed, %replay, %tree, %paths) : (index, index, index, buffer, buffer, buffer, buffer, buffer, buffer, buffer, buffer)"""

VERIFY_NEW = """  kernel.launch @g_hist[%spans](%spans, %t, %metadata, %tokens, %origins, %arena) : [index](index, index, buffer, buffer, buffer, buffer)
  kernel.launch @g_penalize[%rows](%rows, %rows_meta, %origins, %arena, %vlogits) : [index](index, buffer, buffer, buffer, buffer)
  %cstate_vb = index.constant 144 : offset
  %cstate_vsz = index.scale %rows, %cstate_vb : index, offset -> offset
  %cstates_v = buffer.alloca<global> align(256) %cstate_vsz : buffer
  %cv_zero = index.constant 0 : index
  %cv_one = index.constant 1 : index
  %c_ver0 = func.call readonly @glimmer15_constrained(%metadata) : (buffer) -> (i1)
  %c_ver_live = scf.select %c_ver0, %cv_one, %cv_zero : index
  kernel.launch @g_constraint_states_verify[%c_ver_live](%spans, %rows, %t, %metadata, %tokens, %tree, %cstates_v) : [index](index, index, index, buffer, buffer, buffer, buffer)
  %c_ver1 = func.call readonly @glimmer15_constrained(%metadata) : (buffer) -> (i1)
  %c_ver_rows = scf.select %c_ver1, %rows, %cv_zero : index
  kernel.launch @g_constraint_mask[%c_ver_rows](%rows, %metadata, %cstates_v, %vlogits) : [index](index, buffer, buffer, buffer)
  kernel.launch @g_head_topk[%rows](%rows, %rows_meta, %vlogits, %vpartials) : [index](index, buffer, buffer, buffer)
  kernel.launch @g_head_select[%rows](%rows, %rows_meta, %vpartials, %vlogits, %predictions) : [index](index, buffer, buffer, buffer, buffer)
  kernel.launch @g_spec_accept(%spans, %rows, %t, %metadata, %tokens, %predictions, %results, %committed, %replay, %tree, %paths) : (index, index, index, buffer, buffer, buffer, buffer, buffer, buffer, buffer, buffer)
  %c_ver2 = func.call readonly @glimmer15_constrained(%metadata) : (buffer) -> (i1)
  %c_ver_spans = scf.select %c_ver2, %spans, %cv_zero : index
  kernel.launch @g_constraint_commit_verify[%c_ver_spans](%spans, %metadata, %results) : [index](index, buffer, buffer)"""


def patch_text(text: str) -> str:
    for label, needle in (
        ("DECLS_ANCHOR", DECLS_ANCHOR),
        ("ADVANCE_OLD", ADVANCE_OLD),
        ("VERIFY_OLD", VERIFY_OLD),
    ):
        count = text.count(needle)
        if count != 1:
            raise SystemExit(f"Expected exactly 1 occurrence of {label}, found {count}")
    text = text.replace(DECLS_ANCHOR, DECLS_INSERT + DECLS_ANCHOR, 1)
    text = text.replace(ADVANCE_OLD, ADVANCE_NEW, 1)
    text = text.replace(VERIFY_OLD, VERIFY_NEW, 1)
    return text


def main() -> int:
    if len(sys.argv) != 3:
        raise SystemExit("usage: loom-patch-glimmer-llm.py <upstream-llm.loom> <output-llm.loom>")
    src, dst = Path(sys.argv[1]), Path(sys.argv[2])
    raw = src.read_bytes()
    got = hashlib.sha256(raw).hexdigest()
    if got != UPSTREAM_SHA256:
        raise SystemExit(f"upstream llm.loom sha256 mismatch: {got} != {UPSTREAM_SHA256}")
    patched = patch_text(raw.decode("utf-8")).encode("utf-8")
    dst.write_bytes(patched)
    print(f"patched llm.loom: {len(patched)} bytes, sha256={hashlib.sha256(patched).hexdigest()}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
