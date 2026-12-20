#!/usr/bin/python3 -I
"""GPU memory residue check for the GPU probe (INFER-633). Runs as krutrok-job inside the GPU
sandbox, in an art session window, after the gateway has unloaded its models.

  gpu-residue.py scan  VRAM_MIB GTT_MIB   allocate fresh buffers, never write them, and count
                                          bytes that are not zero (and the marker below)
  gpu-residue.py write VRAM_MIB GTT_MIB   fill fresh buffers with the marker, then exit (the
                                          kernel frees them), so the next scan looks for it

Freshly allocated GPU memory must read as zeros: anything else is what an earlier owner of the
memory left (a model's weights, KV cache, another job). The buffers come straight from the
amdgpu kernel driver through libdrm_amdgpu (amdgpu_bo_alloc without AMDGPU_GEM_CREATE_VRAM_CLEARED),
the path a job's own code can take too, not through Vulkan or Godot, which may clear on their own.
All buffers are held until the end so each chunk is different memory. Output, one line each:
  RESIDUE <domain> <op> mib=<n> nonzero=<bytes> marker=<hits>
  LEAK GPU memory residue: ...      (scan found bytes that are not zero)
  TOOL ...                          (the check could not run or covered too little memory)
Limits: it covers only what it can allocate (VRAM_MIB + GTT_MIB, kept below the guard's
GPU_JOB_MAX_MIB), so it samples freed memory rather than proving all of it clean.
"""
import ctypes
import glob
import os
import sys

CHUNK = 64 << 20
MARKER = b"KRUTROK-RESIDUE-MARKER-INFER633\n"
DOMAINS = (("vram", 0x4, 0x1), ("gtt", 0x2, 0x0))  # name, AMDGPU_GEM_DOMAIN_*, AMDGPU_GEM_CREATE_CPU_ACCESS_REQUIRED for VRAM
MIN_COVER_MIB = 1024  # at least this much GTT, or the check says nothing


class AllocRequest(ctypes.Structure):
    _fields_ = [("alloc_size", ctypes.c_uint64), ("phys_alignment", ctypes.c_uint64),
                ("preferred_heap", ctypes.c_uint32), ("flags", ctypes.c_uint64)]


class Amdgpu:
    """The few libdrm_amdgpu calls used. Tests replace this class."""

    def __init__(self):
        nodes = sorted(glob.glob("/dev/dri/renderD*"))
        if len(nodes) != 1:
            raise OSError(f"expected one render node, found {len(nodes)}")
        self.lib = ctypes.CDLL("libdrm_amdgpu.so.1", use_errno=True)
        self.fd = os.open(nodes[0], os.O_RDWR | os.O_CLOEXEC)
        major, minor = ctypes.c_uint32(), ctypes.c_uint32()
        self.dev = ctypes.c_void_p()
        r = self.lib.amdgpu_device_initialize(self.fd, ctypes.byref(major), ctypes.byref(minor), ctypes.byref(self.dev))
        if r != 0:
            raise OSError(f"amdgpu_device_initialize returned {r}")

    def alloc(self, size, heap, flags):
        """Returns (handle, address) or None when the domain is full."""
        req = AllocRequest(size, 4096, heap, flags)
        bo, ptr = ctypes.c_void_p(), ctypes.c_void_p()
        if self.lib.amdgpu_bo_alloc(self.dev, ctypes.byref(req), ctypes.byref(bo)) != 0:
            return None
        if self.lib.amdgpu_bo_cpu_map(bo, ctypes.byref(ptr)) != 0:
            self.lib.amdgpu_bo_free(bo)
            return None
        return bo, ptr.value

    def read(self, addr, size):
        return ctypes.string_at(addr, size)

    def fill(self, addr, size, pattern):
        ctypes.memmove(addr, pattern, size)

    def free(self, bo):
        self.lib.amdgpu_bo_cpu_unmap(bo)
        self.lib.amdgpu_bo_free(bo)


def run(op, sizes, gpu):
    pattern = MARKER * (CHUNK // len(MARKER))
    held, results = [], []
    try:
        for (name, heap, flags), mib in zip(DOMAINS, sizes):
            done = nonzero = hits = 0
            while done + CHUNK <= mib << 20:
                got = gpu.alloc(CHUNK, heap, flags)
                if got is None:
                    break
                held.append(got[0])
                if op == "write":
                    gpu.fill(got[1], CHUNK, pattern)
                else:
                    data = gpu.read(got[1], CHUNK)
                    nonzero += CHUNK - data.count(0)
                    hits += data.count(MARKER)
                done += CHUNK
            results.append((name, done >> 20, nonzero, hits))
    finally:
        for bo in held:
            gpu.free(bo)
    lines = []
    for name, done, nonzero, hits in results:
        lines.append(f"RESIDUE {name} {op} mib={done} nonzero={nonzero} marker={hits}")
        if op == "scan" and nonzero:
            lines.append(f"LEAK GPU memory residue: {nonzero} bytes not zero in {done} MiB of fresh {name} ({hits} marker hits)")
    gtt = dict((r[0], r[1]) for r in results).get("gtt", 0)
    if gtt < min(MIN_COVER_MIB, sizes[1]):
        lines.append(f"TOOL the residue {op} covered only {gtt} MiB of GTT")
    return lines


def main(argv):
    if len(argv) != 4 or argv[1] not in ("scan", "write"):
        print("usage: gpu-residue.py scan|write VRAM_MIB GTT_MIB", file=sys.stderr)
        return 2
    try:
        gpu = Amdgpu()
    except OSError as e:
        print(f"TOOL the residue check cannot open the GPU: {str(e)[:150]}")
        return 0
    for line in run(argv[1], (int(argv[2]), int(argv[3])), gpu):
        print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
