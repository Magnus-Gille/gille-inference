#!/usr/bin/env python3
"""Write the Loom package that serves Bespoke-Nimble-9B. See README.md.

    build-package.py --clef PATH/clef_gpu.loom --out DIR

The backbone kernels come unchanged from the pinned Clef-flash package, which has the same Qwen3.5 9B
backbone. This script adds the kernels in kernels.loom, an attention kernel for Strix Halo and one
command program per compiled size. The result is the same on every run.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
CLEF_REPOSITORY = "aegisofpaean/Cloudflare_clef-flash-GGUF-loom"
CLEF_GPU_SHA256 = "84168c43c66fe0adb2e12176b8717fb574ade14aca7bb91db8031641209d29a6"
GGUF_NAME = "Bespoke-Nimble-9B-Q8_0.gguf"

LAYERS = 32
MAX_TOKENS = 2048          # per epoch, shared text and question endings together
KV_SLOTS = 10240           # 8,192 tokens of shared text and one epoch of question endings
KV_BASE = 52690944         # after 24 recurrent states and 24 convolution tails
KV_PLANE = KV_SLOTS * 4 * 256 * 2
STORAGE_BYTES = KV_BASE + 8 * 2 * KV_PLANE
STAGES = (128, 256, 384, 512, 768, 1024, 1536, 2048)
PAYLOAD_BYTES = 49344
MAX_OPTIONS = 4080
OUTPUT_BYTES = MAX_OPTIONS * 4

KEPT = ["g_embed_q8_0", "g_rmsnorm_4096", "g_row_scale_f16_live", "g_gdn_qk_l2norm",
        "g_gdn_norm_gate", "g_split_q_gate_norm_rope_kv16",
        *(f"g_gemm_q8_0_{kind}_m{rows}" for rows in (128, 256) for kind in ("store", "acc", "swiglu"))]


def replace(text: str, old: str, new: str, count: int) -> str:
    if text.count(old) != count:
        raise SystemExit(f"expected {count} of {old!r}, found {text.count(old)}")
    return text.replace(old, new)


def upstream(source: str) -> str:
    """The kept kernels, with this package's size limits and the segment position in the rotary embedding."""
    parts = ["target.decl @device\namdgpu.target<gfx11-generic> @rdna3\n",
             source[source.index("func.def inline @g_q8_0_values"):].split("\n}\n", 1)[0] + "\n}\n"]
    for name in KEPT:
        match = re.search(rf"^kernel\.def (?:target\(@rdna3\) )?export\(\"{name}\"\).*?^}}$", source, re.S | re.M)
        # A kernel has two bodies, the launch configuration and the code, joined by `} launch(`.
        if not match:
            raise SystemExit(f"kernel {name} is missing")
        parts.append(match.group(0) + "\n")
    text = "\n".join(parts)
    text = replace(text, "    %pos32 = index.cast %abs_tok : index to i32\n",
                   "    %slot32 = index.cast %abs_tok : index to i32\n"
                   "    %seg_start, %seg_before = func.call @g_segment(%input, %tok) : (buffer, index) -> (i32, i32)\n"
                   "    %skipped = scalar.subi %seg_start, %seg_before : i32\n"
                   "    %pos32 = scalar.subi %slot32, %skipped : i32\n", 1)
    text = replace(text, "view<16384x4x256xf16>", f"view<{KV_SLOTS}x4x256xf16>", 18)
    text = replace(text, "0, 16383)", f"0, {KV_SLOTS - 1})", 2)
    text = replace(text, "%kv_layer_stride = index.constant 67108864", f"%kv_layer_stride = index.constant {2 * KV_PLANE}", 1)
    text = replace(text, "%k_plane_bytes = index.constant 33554432", f"%k_plane_bytes = index.constant {KV_PLANE}", 1)
    # The gate values follow the 8,192 query, key and value channels of each token.
    text = replace(text, "    %z_view = buffer.view %z[%zero] : buffer -> view<[%tokens]x4096xf32>\n",
                   "    %gate_at = index.constant 32768 : offset\n"
                   "    %one_step = index.constant 1 : index\n"
                   "    %token_step = index.constant 12288 : index\n"
                   "    %gate_layout = encoding.layout.strided [%token_step, %one_step] : encoding<layout>\n"
                   "    %z_view = buffer.view %z[%gate_at] : buffer -> view<[%tokens]x4096xf32, %gate_layout>\n", 1)
    text, loads = re.subn(r"(view\.load %z_view\[%tok, %i\d\] : )view<\[%tokens\]x4096xf32>",
                          r"\1view<[%tokens]x4096xf32, %gate_layout>", text)
    assert loads == 4
    return text


def recurrence(source: str) -> str:
    """The upstream recurrence, restarted from the end of the shared text at every segment."""
    match = re.search(r"^kernel\.def export\(\"g_gdn_prefill_recurrence\"\).*?^}$", source, re.S | re.M)
    assert match
    text = match.group(0)
    vec = "vector<4xf32>"
    text = replace(text, "  %save_state = scalar.cmpi eq, %is_final32, %c0_i32 : i32\n",
                   "  %save_state = scalar.cmpi ne, %is_final32, %c0_i32 : i32\n"
                   "  %prefix32 = view.load %hdr[1] : view<16xi32> -> i32\n"
                   "  %off_seg = index.constant 8256 : offset\n"
                   "  %segs = buffer.view %input[%off_seg] : buffer -> view<2048xi32>\n", 1)
    old_args = ", ".join(f"%s{i} = %init{i} : {vec}" for i in range(4))
    new_args = ", ".join([*(f"%r{i} = %init{i} : {vec}" for i in range(4)), *(f"%p{i} = %init{i} : {vec}" for i in range(4))])
    text = replace(text, f"({old_args}) -> ({', '.join([vec] * 4)}) {{\n    %bt = index.assume %t [lt(%t, %tokens)] : index\n",
                   f"({new_args}) -> ({', '.join([vec] * 8)}) {{\n    %bt = index.assume %t [lt(%t, %tokens)] : index\n"
                   "    %t32 = index.cast %bt : index to i32\n"
                   "    %ts = index.assume %bt [range(%bt, 0, 2047)] : index\n"
                   "    %seg = view.load %segs[%ts] : view<2048xi32> -> i32\n"
                   "    %in_prefix = scalar.cmpi ult, %t32, %prefix32 : i32\n"
                   "    %after_prefix = scalar.cmpi uge, %t32, %prefix32 : i32\n"
                   "    %at_start = scalar.cmpi eq, %seg, %t32 : i32\n"
                   "    %restart = scalar.andi %at_start, %after_prefix : i1\n"
                   + "".join(f"    %s{i} = scf.select %restart, %p{i}, %r{i} : {vec}\n" for i in range(4)), 1)
    text = replace(text, f"    scf.yield %ns0, %ns1, %ns2, %ns3 : {', '.join([vec] * 4)}\n",
                   "".join(f"    %np{i} = scf.select %in_prefix, %ns{i}, %p{i} : {vec}\n" for i in range(4))
                   + f"    scf.yield {', '.join([*(f'%ns{i}' for i in range(4)), *(f'%np{i}' for i in range(4))])} : {', '.join([vec] * 8)}\n", 1)
    text = replace(text, "  %fs0, %fs1, %fs2, %fs3 = scf.for", "  %e0, %e1, %e2, %e3, %fs0, %fs1, %fs2, %fs3 = scf.for", 1)
    return text + "\n"


def attention() -> str:
    """Tiled attention with cooperative-matrix instructions, 16 tokens by 32 keys at a time.

    The structure (transposed scores, half of the dimensions per wave, running maximum) is that of
    g_attention_flash2 in loom-fun/unsloth-Qwen3.5-9B-loom (MIT). New here: a flat KV cache and the segment
    mask. A token sees the shared text and its own segment up to itself, and the output is gated.
    """
    v8, v16, v16h = "vector<8xf32>", "vector<16xf32>", "vector<16xf16>"
    out = ['''// Generated by build-package.py: attention().
kernel.def target(@rdna3) export("g_segment_attention") @g_segment_attention(%tokens: index) {
  %c1 = index.constant 1 : index
  %ckv = index.constant 4 : index
  %c16 = index.constant 16 : index
  %clanes = index.constant 256 : index
  %tiles = index.div %tokens, %c16 : index
  kernel.launch.config workgroups(%tiles, %ckv, %c1) workgroup_size(%clanes, %c1, %c1) : index
} launch(%tokens_arg: index, %input: buffer, %q: buffer, %storage: buffer, %attn_idx_arg: index, %gate: buffer, %out: buffer) {
  %tokens = index.assume %tokens_arg [range(%tokens_arg, 64, 2048), multiple_of(%tokens_arg, 16)] : index
  %attn_idx = index.assume %attn_idx_arg [range(%attn_idx_arg, 0, 7)] : index
  %origin = index.constant 0 : offset
  %c0 = index.constant 0 : index
  %c1 = index.constant 1 : index
  %c2 = index.constant 2 : index
  %c4 = index.constant 4 : index
  %c8 = index.constant 8 : index
  %c15 = index.constant 15 : index
  %c16 = index.constant 16 : index
  %c31 = index.constant 31 : index
  %c32 = index.constant 32 : index
  %c128 = index.constant 128 : index
  %c256 = index.constant 256 : index
  %tile_count = index.div %tokens, %c16 : index
  %tile_id = kernel.workgroup.id<x> : index
  %tile = index.assume %tile_id [lt(%tile_id, %tile_count)] : index
  %kv_id = kernel.workgroup.id<y> : index
  %kv = index.assume %kv_id [range(%kv_id, 0, 3)] : index
  %first_token = index.mul %tile, %c16 : index
  %hdr = buffer.view %input[%origin] : buffer -> view<16xi32>
  %active32 = view.load %hdr[0] : view<16xi32> -> i32
  %cursor_raw = view.load %hdr[4] : view<16xi32> -> i32
  %active_b = scalar.assume %active32 [range(%active32, 1, 2048)] : i32
  %cursor32 = scalar.assume %cursor_raw [range(%cursor_raw, 0, 8191)] : i32
  %active = index.cast %active_b : i32 to index
  %cursor = index.cast %cursor32 : i32 to index
  %is_live = index.cmp ult, %first_token, %active : index
  scf.if %is_live {
  %workitem_id = kernel.workitem.id<x> : index
  %workitem = index.assume %workitem_id [range(%workitem_id, 0, 255)] : index
  %wave_id = kernel.subgroup.id : index
  %wave = index.assume %wave_id [range(%wave_id, 0, 7)] : index
  %lane_id = kernel.subgroup.lane.id : index
  %lane = index.assume %lane_id [range(%lane_id, 0, 31)] : index
  %lane_col = index.rem %lane, %c16 : index
  %lane_half = index.div %lane, %c16 : index
  %hi_half = index.cmp ne, %lane_half, %c0 : index
  %head_in_group = index.div %wave, %c2 : index
  %dim_half = index.rem %wave, %c2 : index
  %head_value = index.madd %kv, %c4, %head_in_group : index
  %head = index.assume %head_value [range(%head_value, 0, 15)] : index
  %dim_base = index.mul %dim_half, %c128 : index

  // Keys 0 .. the slot of the tile's last live token.
  %tile_last = index.add %first_token, %c15 : index
  %active_last = index.sub %active, %c1 : index
  %last_token = index.min %tile_last, %active_last : index
  %pos_last = index.add %cursor, %last_token : index
  %key_round = index.add %pos_last, %c32 : index
  %key_tiles_v = index.div %key_round, %c32 : index
  %key_tiles = index.assume %key_tiles_v [range(%key_tiles_v, 1, 320)] : index

  // This lane's query and what it may see: slots below %hole_lo, and from %hole_hi to itself.
  %q_token_value = index.add %first_token, %lane_col : index
  %q_token = index.assume %q_token_value [lt(%q_token_value, %tokens)] : index
  %q_live = index.cmp ult, %q_token, %active : index
  %seg_start, %seg_before = func.call @g_segment(%input, %q_token) : (buffer, index) -> (i32, i32)
  %q_token32 = index.cast %q_token : index to i32
  %self32 = scalar.addi %cursor32, %q_token32 : i32
  %hole_lo = scalar.addi %cursor32, %seg_before : i32
  %hole_hi = scalar.addi %cursor32, %seg_start : i32
  %self_v = vector.splat %self32 : vector<8xi32>
  %hole_lo_v = vector.splat %hole_lo : vector<8xi32>
  %hole_hi_v = vector.splat %hole_hi : vector<8xi32>
  %two_i32 = scalar.constant 2 : i32
  %half32 = index.cast %lane_half : index to i32
  %row_off = vector.iota %half32 step %two_i32 : vector<8xi32>

  %k_bytes = index.constant 16896 : offset
  %k_tile = buffer.alloca<workgroup> align(16) %k_bytes : buffer
  %k_view = buffer.view %k_tile[%origin] : buffer -> view<32x264xf16>
  %vt_bytes = index.constant 20480 : offset
  %vt_tile = buffer.alloca<workgroup> align(16) %vt_bytes : buffer
  %vt_view = buffer.view %vt_tile[%origin] : buffer -> view<256x40xf16>
  %s_bytes = index.constant 16384 : offset
  %s_tile = buffer.alloca<workgroup> align(16) %s_bytes : buffer
  %s_view = buffer.view %s_tile[%origin] : buffer -> view<256x16xf32>
  %q_view = buffer.view %q[%origin] : buffer -> view<[%tokens]x16x256xf32>''',
           f"  %kv_base = index.constant {KV_BASE} : offset\n"
           f"  %kv_layer_stride = index.constant {2 * KV_PLANE} : offset\n"
           f"  %k_plane_bytes = index.constant {KV_PLANE} : offset\n"
           "  %kv_l_off = index.scale %attn_idx, %kv_layer_stride : index, offset -> offset\n"
           "  %k_off = index.add %kv_base, %kv_l_off : offset\n"
           "  %v_off = index.add %k_off, %k_plane_bytes : offset\n"
           f"  %k_cache = buffer.view %storage[%k_off] : buffer -> view<{KV_SLOTS}x4x256xf16>\n"
           f"  %v_cache = buffer.view %storage[%v_off] : buffer -> view<{KV_SLOTS}x4x256xf16>"]
    add = out.append
    # This wave's half of Q, held for the whole key loop.
    for c in range(8):
        add(f'''  %qd{c}_o = index.constant {16 * c} : index
  %qd{c}_v = index.add %dim_base, %qd{c}_o : index
  %qd{c} = index.assume %qd{c}_v [range(%qd{c}_v, 0, 240)] : index
  %qraw{c} = vector.load %q_view[%q_token, %head, %qd{c}] : view<[%tokens]x16x256xf32> -> {v16}
  %qh{c} = vector.fptrunc %qraw{c} : {v16} to {v16h}
  %qf{c} = vector.fragment<rhs> %qh{c} shape [%c16, %c16] : {v16h}''')
    accumulators = [f"%a{c}" for c in range(8)]
    types = ", ".join(["f32", "f32", *[v8] * 8])
    add(f'''  %zero8 = vector.splatf 0.0 : {v8}
  %init = vector.fragment<init> %zero8 shape [%c16, %c16] : {v8}
  %zero_f = scalar.constant 0.0 : f32
  %one_f = scalar.constant 1.0 : f32
  %neg_big = scalar.constant -3.0e38 : f32
  %neg_v = vector.splat %neg_big : {v8}
  %scale = scalar.constant 0.0625 : f32
  %scale_v = vector.splat %scale : {v8}
  %exchange = scalar.constant 16 : i32
  %width = scalar.constant 32 : i32
  %kz = vector.splatf 0.0 : vector<32xf16>
  %st_key = index.rem %workitem, %c32 : index
  %st_seg = index.div %workitem, %c32 : index
  %st_dim_value = index.mul %st_seg, %c32 : index
  %st_dim = index.assume %st_dim_value [range(%st_dim_value, 0, 224)] : index
  %my_s0 = index.mul %wave, %c32 : index
  %my_s1 = index.add %my_s0, %c16 : index
  %even_half = index.cmp eq, %dim_half, %c0 : index
  %other_half = scf.select %even_half, %c1, %c0 : index
  %partner_value = index.madd %head_in_group, %c2, %other_half : index
  %partner = index.assume %partner_value [range(%partner_value, 0, 7)] : index
  %their_s0 = index.mul %partner, %c32 : index
  %their_s1 = index.add %their_s0, %c16 : index
  %row0 = index.constant 0 : index
  %row1 = index.constant 16 : index
  %kbo0 = scalar.constant 0 : i32
  %kbo1 = scalar.constant 16 : i32

  %m_end, %l_end, {", ".join(f"%o{c}" for c in range(8))} = scf.for %kt = [%c0 to %key_tiles step %c1](%m = %neg_big : f32, %l = %zero_f : f32, {", ".join(f"{a} = %init : {v8}" for a in accumulators)}) -> ({types}) {{
    %tile_key = index.mul %kt, %c32 : index
    %key_pos = index.add %tile_key, %st_key : index
    %key_valid = index.cmp ule, %key_pos, %pos_last : index
    // Slots past the last live token are not written: they are staged as zeros.
    %kvals, %vvals = scf.if %key_valid -> (vector<32xf16>, vector<32xf16>) {{
      %kp = index.assume %key_pos [range(%key_pos, 0, {KV_SLOTS - 1})] : index
      %kh = vector.load %k_cache[%kp, %kv, %st_dim] : view<{KV_SLOTS}x4x256xf16> -> vector<32xf16>
      %vh = vector.load %v_cache[%kp, %kv, %st_dim] : view<{KV_SLOTS}x4x256xf16> -> vector<32xf16>
      scf.yield %kh, %vh : vector<32xf16>, vector<32xf16>
    }} else {{
      scf.yield %kz, %kz : vector<32xf16>, vector<32xf16>
    }}
    vector.store %kvals, %k_view[%st_key, %st_dim] : vector<32xf16>, view<32x264xf16>
    scf.for %j = [%c0 to %c32 step %c1] unroll {{
      %vj = vector.extract %vvals[%j] : vector<32xf16> -> f16
      %vt_row_value = index.add %st_dim, %j : index
      %vt_row = index.assume %vt_row_value [range(%vt_row_value, 0, 255)] : index
      view.store %vj, %vt_view[%vt_row, %st_key] : f16, view<256x40xf16>
    }}
    kernel.barrier<workgroup> scope(workgroup) ordering(acq_rel)
    %tf32 = index.cast %tile_key : index to i32''')
    for b in (0, 1):
        previous = "%init"
        for c in range(8):
            add(f'''    %kl{b}_{c} = vector.fragment.load<lhs> %k_view[%row{b}, %qd{c}] shape [%c16, %c16] : view<32x264xf16> -> {v16h}
    %s{b}_{c} = vector.mma %kl{b}_{c}, %qf{c}, {previous} : {v16h}, {v16h}, {v8}''')
            previous = f"%s{b}_{c}"
        add(f"    vector.fragment.store<result> {previous}, %s_view[%my_s{b}, %c0] shape [%c16, %c16] : {v8}, view<256x16xf32>")
    add("    kernel.barrier<workgroup> scope(workgroup) ordering(acq_rel)")
    for b in (0, 1):
        add(f'''    %sp{b} = vector.fragment.load<result> %s_view[%their_s{b}, %c0] shape [%c16, %c16] : view<256x16xf32> -> {v8}
    %st{b} = vector.addf %s{b}_7, %sp{b} : {v8}
    %sc{b} = vector.mulf %st{b}, %scale_v : {v8}
    %base{b} = scalar.addi %tf32, %kbo{b} : i32
    %base{b}_v = vector.splat %base{b} : vector<8xi32>
    %kpos{b} = vector.addi %base{b}_v, %row_off : vector<8xi32>
    %causal{b} = vector.cmpi sle, %kpos{b}, %self_v : vector<8xi32> -> vector<8xi1>
    %shared{b} = vector.cmpi slt, %kpos{b}, %hole_lo_v : vector<8xi32> -> vector<8xi1>
    %own{b} = vector.cmpi sge, %kpos{b}, %hole_hi_v : vector<8xi32> -> vector<8xi1>
    %seen{b} = vector.ori %shared{b}, %own{b} : vector<8xi1>
    %valid{b} = vector.andi %causal{b}, %seen{b} : vector<8xi1>
    %masked{b} = vector.select %valid{b}, %sc{b}, %neg_v : {v8}
    %lmax{b} = vector.reduce<maxnumf> %masked{b}, %neg_big : {v8}, f32''')
    add(f'''    %lmax = scalar.maxnumf %lmax0, %lmax1 : f32
    %omax, %omax_u = kernel.subgroup.shuffle<xor> %lmax, %exchange, %width : f32, i32, i32
    %tmax = scalar.maxnumf %lmax, %omax : f32
    %m_new = scalar.maxnumf %m, %tmax : f32
    %m_shift = scalar.subf %m, %m_new : f32
    %alpha = scalar.expf<afn> %m_shift : f32
    %m_new_v = vector.splat %m_new : {v8}''')
    for b in (0, 1):
        add(f'''    %sh{b} = vector.subf %masked{b}, %m_new_v : {v8}
    %pe{b} = vector.expf<afn> %sh{b} : {v8}
    %p{b} = vector.select %valid{b}, %pe{b}, %zero8 : {v8}
    %ls{b} = vector.reduce<addf> %p{b}, %zero_f : {v8}, f32''')
        for e in range(8):
            add(f'''    %ei{b}_{e} = index.constant {e} : index
    %pi{b}_{e} = vector.extract %p{b}[%ei{b}_{e}] : {v8} -> f32
    %po{b}_{e}, %pu{b}_{e} = kernel.subgroup.shuffle<xor> %pi{b}_{e}, %exchange, %width : f32, i32, i32''')
        add(f'''    %partner{b} = vector.from_elements {", ".join(f"%po{b}_{e}" for e in range(8))} : {v8}
    %even{b} = scf.select %hi_half, %partner{b}, %p{b} : {v8}
    %odd{b} = scf.select %hi_half, %p{b}, %partner{b} : {v8}
    %pt{b}_f = vector.interleave<0> %even{b}, %odd{b} : {v8}, {v8} -> {v16}
    %pt{b}_h = vector.fptrunc %pt{b}_f : {v16} to {v16h}
    %pt{b} = vector.fragment<rhs> %pt{b}_h shape [%c16, %c16] : {v16h}''')
    add(f'''    %lsum = scalar.addf %ls0, %ls1 : f32
    %osum, %osum_u = kernel.subgroup.shuffle<xor> %lsum, %exchange, %width : f32, i32, i32
    %tsum = scalar.addf %lsum, %osum : f32
    %l_scaled = scalar.mulf %l, %alpha : f32
    %l_new = scalar.addf %l_scaled, %tsum : f32
    %alpha_v = vector.splat %alpha : {v8}''')
    for c in range(8):
        add(f'''    %os{c} = vector.mulf %a{c}, %alpha_v : {v8}
    %vl0_{c} = vector.fragment.load<lhs> %vt_view[%qd{c}, %row0] shape [%c16, %c16] : view<256x40xf16> -> {v16h}
    %pl0_{c} = vector.mma %vl0_{c}, %pt0, %os{c} : {v16h}, {v16h}, {v8}
    %vl1_{c} = vector.fragment.load<lhs> %vt_view[%qd{c}, %row1] shape [%c16, %c16] : view<256x40xf16> -> {v16h}
    %pl1_{c} = vector.mma %vl1_{c}, %pt1, %pl0_{c} : {v16h}, {v16h}, {v8}''')
    add(f'''    kernel.barrier<workgroup> scope(workgroup) ordering(acq_rel)
    scf.yield %m_new, %l_new, {", ".join(f"%pl1_{c}" for c in range(8))} : {types}
  }}
  // O^T / l, gate, stored through a transposed view: (dimension, token) -> out[token, head * 256 + dimension].
  %inv_live = scalar.divf %one_f, %l_end : f32
  %inv_l = scf.select %q_live, %inv_live, %zero_f : f32
  %inv_v = vector.splat %inv_l : {v8}
  %cqd = index.constant 4096 : index
  %out_layout = encoding.layout.strided [%c1, %cqd] : encoding<layout>
  %out_first_a = index.mul %first_token, %cqd : index
  %head_col = index.mul %head, %c256 : index
  %head_half = index.add %head_col, %dim_base : index
  %out_first = index.add %out_first_a, %head_half : index
  %four = index.constant 4 : offset
  %out_offset = index.scale %out_first, %four : index, offset -> offset
  %out_view = buffer.view %out[%out_offset] : buffer -> view<128x16xf32, %out_layout>
  %gate_view = buffer.view %gate[%out_offset] : buffer -> view<128x16xf32, %out_layout>''')
    for c in range(8):
        add(f'''  %ou{c} = vector.mulf %o{c}, %inv_v : {v8}
  %gf{c} = vector.fragment.load<result> %gate_view[%qd{c}_o, %c0] shape [%c16, %c16] : view<128x16xf32, %out_layout> -> {v8}
  %gs{c} = vector.logisticf<afn> %gf{c} : {v8}
  %of{c} = vector.mulf %ou{c}, %gs{c} : {v8}
  vector.fragment.store<result> %of{c}, %out_view[%qd{c}_o, %c0] shape [%c16, %c16] : {v8}, view<128x16xf32, %out_layout>''')
    add("  }\n  kernel.return\n}\n")
    return "\n".join(out)


def command(rows: int) -> str:
    """The whole model for one epoch. `rows` is the row tile of the matrix kernels: 256 or 128."""
    text = [f'''command.def public target(@device) @nimble.decide_m{rows}() launch(%parameters: buffer, %input: buffer, %output: buffer, %storage: buffer) {{
  %t = config.get @nimble.tokens : index
  %n1024 = index.constant 1024 : index
  %n4096 = index.constant 4096 : index
  %n8192 = index.constant 8192 : index
  %n12288 = index.constant 12288 : index
  %live = index.constant 0 : index''']
    add = text.append

    def scratch(name: str, per_token: int = 0, fixed: int = 0) -> None:
        if per_token:
            add(f"  %u_{name} = index.constant {per_token} : offset\n"
                f"  %b_{name} = index.scale %t, %u_{name} : index, offset -> offset")
        else:
            add(f"  %b_{name} = index.constant {fixed} : offset")
        add(f"  %{name} = buffer.alloca<global> align(256) %b_{name} : buffer")

    for name, size in (("x", 16384), ("h", 16384), ("h16", 8192), ("scales", 8), ("wide", 32768),
                       ("mid_a", 16384), ("mid_b", 16384), ("narrow_a", 4096), ("narrow_b", 4096), ("galpha", 128),
                       ("gbeta", 128), ("ff", 49152), ("ff16", 24576)):
        scratch(name, per_token=size)
    scratch("hq", fixed=16 * 4096 * 4)
    scratch("logits", fixed=OUTPUT_BYTES)

    def weight(name: str, tensor: str, size: int, kind: str) -> str:
        add(f'  %{name} = command.parameter %parameters, "{tensor}" : view<{size}x{kind}>')
        return f"view<{size}x{kind}>"

    def launch(kernel: str, grid: str, arguments: list[tuple[str, str]]) -> None:
        names, kinds = ", ".join(a for a, _ in arguments), ", ".join(k for _, k in arguments)
        square = f"[{grid}]" if grid else ""
        kinds = f"[{', '.join(['index'] * (grid.count(',') + 1))}]({kinds})" if grid else f"({kinds})"
        add(f"  kernel.launch @{kernel}{square}({names}) : {kinds}")

    index, buf = "index", "buffer"

    def scale(source: str, target: str, width: str) -> None:
        launch("g_row_scale_f16_live", "%t", [("%t", index), ("%input", buf), ("%live", index), (width, index), (source, buf),
                                              ("%scales", buf), (target, buf)])

    def multiply(kind: str, tensors: list[str], tag: str, inputs: str, outputs: str, source: str, target: str) -> None:
        width_in, width_out = int(inputs[2:]), int(outputs[2:])
        weights = [(f"%{tag}{i}", weight(f"{tag}{i}", tensor, width_in // 32 * 34 * width_out, "i8"))
                   for i, tensor in enumerate(tensors)]
        launch(f"g_gemm_q8_0_{kind}_m{rows}", f"%t, {outputs}", [("%t", index), (inputs, index), (outputs, index), (source, buf),
                                                                ("%scales", buf), *weights, (target, buf)])

    table = weight("w_embed", "token_embd.weight", 1080688640, "i8")
    launch("g_embed_q8_0", "%t", [("%t", index), ("%input", buf), ("%w_embed", table), ("%x", buf)])
    recurrent = full = 0
    for i in range(LAYERS):
        add(f"\n  // Layer {i}")
        norm = weight(f"an{i}", f"blk.{i}.attn_norm.weight", 4096, "f32")
        launch("g_rmsnorm_4096", "%t", [("%t", index), ("%input", buf), ("%x", buf), (f"%an{i}", norm), ("%h", buf)])
        scale("%h", "%h16", "%n4096")
        if i % 4 != 3:
            add(f"  %state{i} = index.constant {recurrent} : index")
            state, recurrent = (f"%state{i}", index), recurrent + 1
            # %ff is free until the feed-forward part of the layer.
            multiply("store", [f"blk.{i}.attn_qkv_gate.weight"], f"qkvz{i}_", "%n4096", "%n12288", "%h16", "%ff")
            kind = weight(f"ba{i}", f"blk.{i}.ssm_beta_alpha.weight", 64 * 4352, "i8")
            launch("g_beta_alpha", "%t", [("%t", index), ("%input", buf), ("%h", buf), (f"%ba{i}", kind), ("%galpha", buf), ("%gbeta", buf)])
            kind = weight(f"conv{i}", f"blk.{i}.ssm_conv1d.weight", 32768, "f32")
            launch("g_gdn_conv_silu", "%t", [("%t", index), ("%input", buf), ("%ff", buf), (f"%conv{i}", kind), ("%storage", buf), state, ("%wide", buf)])
            launch("g_gdn_save_conv_tail", "", [("%t", index), ("%input", buf), ("%ff", buf), ("%storage", buf), state])
            decay = weight(f"decay{i}", f"blk.{i}.ssm_a", 32, "f32")
            bias = weight(f"dt{i}", f"blk.{i}.ssm_dt.bias", 32, "f32")
            launch("g_gdn_qk_l2norm", "%t", [("%t", index), ("%input", buf), ("%wide", buf), ("%galpha", buf), ("%gbeta", buf), (f"%decay{i}", decay), (f"%dt{i}", bias)])
            launch("g_gdn_prefill_recurrence", "", [("%t", index), ("%input", buf), ("%wide", buf), ("%galpha", buf), ("%gbeta", buf), ("%storage", buf), state, ("%mid_b", buf)])
            kind = weight(f"sn{i}", f"blk.{i}.ssm_norm.weight", 128, "f32")
            launch("g_gdn_norm_gate", "%t", [("%t", index), ("%input", buf), ("%mid_b", buf), (f"%sn{i}", kind), ("%ff", buf), ("%h", buf)])
            mixed = f"blk.{i}.ssm_out.weight"
        else:
            add(f"  %cache{i} = index.constant {full} : index")
            cache, full = (f"%cache{i}", index), full + 1
            multiply("store", [f"blk.{i}.attn_q.weight"], f"q{i}_", "%n4096", "%n8192", "%h16", "%ff")
            multiply("store", [f"blk.{i}.attn_k.weight"], f"k{i}_", "%n4096", "%n1024", "%h16", "%narrow_a")
            multiply("store", [f"blk.{i}.attn_v.weight"], f"v{i}_", "%n4096", "%n1024", "%h16", "%narrow_b")
            kind = weight(f"qn{i}", f"blk.{i}.attn_q_norm.weight", 256, "f32")
            weight(f"kn{i}", f"blk.{i}.attn_k_norm.weight", 256, "f32")
            launch("g_split_q_gate_norm_rope_kv16", "%t", [("%t", index), ("%input", buf), ("%ff", buf), ("%narrow_a", buf), ("%narrow_b", buf),
                                                          (f"%qn{i}", kind), (f"%kn{i}", kind), ("%mid_a", buf), ("%mid_b", buf), ("%storage", buf), cache])
            launch("g_segment_attention", "%t", [("%t", index), ("%input", buf), ("%mid_a", buf), ("%storage", buf), cache, ("%mid_b", buf), ("%h", buf)])
            mixed = f"blk.{i}.attn_output.weight"
        scale("%h", "%h16", "%n4096")
        multiply("acc", [mixed], f"o{i}_", "%n4096", "%n4096", "%h16", "%x")
        norm = weight(f"fn{i}", f"blk.{i}.post_attention_norm.weight", 4096, "f32")
        launch("g_rmsnorm_4096", "%t", [("%t", index), ("%input", buf), ("%x", buf), (f"%fn{i}", norm), ("%h", buf)])
        scale("%h", "%h16", "%n4096")
        multiply("swiglu", [f"blk.{i}.ffn_gate.weight", f"blk.{i}.ffn_up.weight"], f"gu{i}_", "%n4096", "%n12288", "%h16", "%ff")
        scale("%ff", "%ff16", "%n12288")
        multiply("acc", [f"blk.{i}.ffn_down.weight"], f"d{i}_", "%n12288", "%n4096", "%ff16", "%x")

    add("\n  // Probabilities of each question's own candidate tokens after its last token")
    norm = weight("w_norm", "output_norm.weight", 4096, "f32")
    launch("g_answer_norm", "", [("%t", index), ("%input", buf), ("%x", buf), ("%w_norm", norm), ("%hq", buf)])
    table = weight("w_out", "output.weight", 1080688640, "i8")
    launch("g_answer_logits", "", [("%input", buf), ("%hq", buf), ("%w_out", table), ("%logits", buf)])
    launch("g_answer_softmax", "", [("%input", buf), ("%logits", buf), ("%output", buf)])
    add("  command.return\n}\n")
    return "\n".join(text)


def gpu_library(source: str) -> str:
    return "\n".join([
        "// Generated by build-package.py; do not edit. Backbone kernels: " + CLEF_REPOSITORY + " (Apache-2.0).",
        upstream(source), (HERE / "kernels.loom").read_text("utf-8"), recurrence(source), attention(),
        "config.decl @nimble.tokens : %value: index where [range(%value, 64, 2048)]\n", command(256), command(128)])


def prepare() -> str:
    """Declares the compiled sizes, the weights and the storage; the control program receives the list of sizes."""
    stages = "".join(f'''
  %tag{i} = scalar.constant {tokens} : i64
  %stage{i} = func.call @stage(%root{256 if tokens % 256 == 0 else 128}, %tag{i}) : (buffer, i64) -> (i32)
  func.call @config_i64(%stage{i}, %key, %tag{i}) : (i32, buffer, i64)
  func.call @parameter(%stage{i}, %zero32, %zero32, %source, %policy) : (i32, i32, i32, i32, buffer)
  %tokens{i} = scalar.constant {tokens} : i32
  view.store %tokens{i}, %sizes[{i}, 0] : i32, view<{len(STAGES)}x2xi32>
  view.store %stage{i}, %sizes[{i}, 1] : i32, view<{len(STAGES)}x2xi32>''' for i, tokens in enumerate(STAGES))
    return f'''// Generated by build-package.py: prepare(). Cold declarations of the Nimble decision package.
func.decl import("prepare") @stage(%root: buffer, %tag: i64) -> (i32)
func.decl import("prepare") @config_i64(%stage: i32, %key: buffer, %value: i64)
func.decl import("prepare") @source_scope(%scope: buffer) -> (i32)
func.decl import("prepare") @parameter(%stage: i32, %binding: i32, %input: i32, %source: i32, %policy: buffer)
func.decl import("prepare", "storage") @declare_storage(%bytes: i64, %alignment: i64) -> (i32)
func.decl import("prepare", "request_storage") @declare_request_storage(%capacity: i64, %root: buffer)

func.def public @decision_prepare_v1(%directory: buffer, %options: buffer) -> (i64, i64, i64, i64, buffer, buffer, buffer) {{
  %zero32 = scalar.constant 0 : i32
  %one = scalar.constant 1 : i64
  %origin = index.constant 0 : offset
  %storage_bytes = scalar.constant {STORAGE_BYTES} : i64
  %alignment = scalar.constant 256 : i64
  %storage = func.call @declare_storage(%storage_bytes, %alignment) : (i64, i64) -> (i32)
  // The storage holds one request from its first epoch to its last.
  %demand = buffer.constant utf8("nimble_request_demand") : buffer
  func.call @declare_request_storage(%one, %demand) : (i64, buffer)
  %root256 = buffer.constant utf8("nimble.decide_m256") : buffer
  %root128 = buffer.constant utf8("nimble.decide_m128") : buffer
  %key = buffer.constant utf8("nimble.tokens") : buffer
  %checkpoint = buffer.constant utf8("model") : buffer
  %policy = buffer.constant utf8("weights.loom") : buffer
  %source = func.call @source_scope(%checkpoint) : (buffer) -> (i32)
  %state_bytes = index.constant {8 * len(STAGES)} : offset
  %state = buffer.alloca<private> align(8) %state_bytes : buffer
  %sizes = buffer.view %state[%origin] : buffer -> view<{len(STAGES)}x2xi32>{stages}
  %payload = scalar.constant {PAYLOAD_BYTES} : i64
  %output = scalar.constant {OUTPUT_BYTES} : i64
  %tokenizer = buffer.constant utf8("") : buffer
  %name = buffer.constant utf8("Bespoke-Nimble-9B-Q8_0") : buffer
  func.return %one, %payload, %output, %output, %tokenizer, %name, %state : i64, i64, i64, i64, buffer, buffer, buffer
}}
'''


WEIGHTS = """// The GGUF tensors are used as they are.
func.def public @prepare_weight(%key: buffer) -> (i64) {
  %bytes = scalar.constant 0 : i64
  func.return %bytes : i64
}
"""


def card() -> dict[str, Any]:
    """Model card in the loom-package format of hrx-loom 0.3.0. The weights are placed by hand, see README.md."""
    origin = {"kind": "hf", "repository": "bespokelabs/Bespoke-Nimble-9B", "revision": "bd792f44ec8e265be861bfcdf4e05967ffe0e858"}
    return {
        "$schema": "https://raw.githubusercontent.com/ROCm/hrx-system/main/loom/py/loom/model/model-card.v1.schema.json",
        "schema_version": 1,
        "model": {"id": "bespokelabs/Bespoke-Nimble-9B", "name": "Bespoke-Nimble-9B Q8_0 for Strix Halo",
                  "description": "Decision model on the Qwen3.5 9B backbone. Requests carry token IDs made by the adapter.",
                  "origin": origin, "license": "Apache-2.0"},
        "programs": {"source": {"directory": "program",
                                "inputs": [{"path": "program/prepare.loom", "data": ["program/weights.loom"]}, "program/control.loom"],
                                "libraries": ["program/nimble_gpu.loom"]}},
        "services": {"decide": {"kind": "decision", "version": 1, "options": []}},
        "variants": {"q8_0": {"services": {"decide": {
            "programs": ["source"],
            "parameters": {"model": {"files": [{"path": f"parameter/{GGUF_NAME}", "format": "gguf"}]}}}}}},
        "presets": {"decision": {"service": "decide", "variant": "q8_0", "programs": "source", "execution": {"pending_requests": 4}}},
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--clef", required=True, type=Path, help=f"program/clef_gpu.loom of {CLEF_REPOSITORY}")
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    source = args.clef.read_bytes()
    if hashlib.sha256(source).hexdigest() != CLEF_GPU_SHA256:
        raise SystemExit("clef_gpu.loom is not the pinned file")
    program = args.out / "program"
    program.mkdir(parents=True, exist_ok=True)
    (args.out / "parameter").mkdir(exist_ok=True)
    for name, text in {"nimble_gpu.loom": gpu_library(source.decode("utf-8")), "prepare.loom": prepare(), "weights.loom": WEIGHTS,
                       "control.loom": (HERE.parent / "program" / "control.loom").read_text("utf-8")}.items():
        (program / name).write_text(text, "utf-8")
    (args.out / "model.json").write_text(json.dumps(card(), indent=2) + "\n", "utf-8")


if __name__ == "__main__":
    main()
