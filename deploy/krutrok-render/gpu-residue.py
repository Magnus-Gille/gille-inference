#!/usr/bin/python3 -I
"""GPU memory residue check for the GPU probe (INFER-633). Runs as krutrok-job inside the GPU
sandbox, in an art session window, after the gateway has unloaded its models.

  gpu-residue.py scan  VRAM_MIB GTT_MIB   allocate fresh buffers, never write them, and count bytes
                                          that are not zero (and the marker below)
  gpu-residue.py write VRAM_MIB GTT_MIB   fill fresh buffers with the marker, free them, allocate the
                                          same amount again in this process and scan it, then fill
                                          those with the marker too and exit holding them, so the
                                          next scan process meets memory freed by process exit

Freshly allocated GPU memory must read as zeros: anything else is what an earlier owner of the
memory left (a model's weights, KV cache, another job). The buffers come straight from the
amdgpu kernel driver through libdrm_amdgpu (amdgpu_bo_alloc without AMDGPU_GEM_CREATE_VRAM_CLEARED),
the path a job's own code can take too, not through Vulkan or Godot, which may clear on their own.

This is a smoke test, not a proof of isolation: it only sees the pages it is given, and nothing
forces the kernel to hand back the pages an earlier owner used. A clean result shows that what it
sampled was cleared; it does not show that all freed memory is. What it can establish:
  - a positive control: the first buffer of each domain, once scanned, gets the marker written
    and read back through the same mapping (the read path sees real memory, not a zero page);
  - coverage: at least MIN_VRAM_MIB and MIN_GTT_MIB (or all that was asked for) in each domain,
    mapped, actually resident there, and (for write) marked, else the result is inconclusive.
    Residency is the growth of the driver's own VRAM/GTT usage counters (AMDGPU_INFO_VRAM_USAGE,
    AMDGPU_INFO_GTT_USAGE) while the buffers are held: device-wide, so it assumes nothing else
    allocates meanwhile (the art session window has the GPU to itself, models unloaded).
Output, one line per domain, then any verdict lines:
  RESIDUE <domain> <op> mib=<n> resident=<n> marked=<n> nonzero=<bytes> marker=<hits> control=ok|failed errors=<n>
  LEAK GPU memory residue: ...      (a scan found bytes that are not zero)
  TOOL ...                          (the check could not run, covered too little, or the control failed)
"""
import ctypes
import glob
import os
import sys

CHUNK = 64 << 20
MARKER = b"KRUTROK-RESIDUE-MARKER-INFER633\n"
# name, AMDGPU_GEM_DOMAIN_*, AMDGPU_GEM_CREATE_CPU_ACCESS_REQUIRED for VRAM, AMDGPU_INFO_*_USAGE
DOMAINS = (("vram", 0x4, 0x1, 0x10), ("gtt", 0x2, 0x0, 0x1f))
MIN_VRAM_MIB = 128
MIN_GTT_MIB = 1024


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
        """Returns (handle, address), or the error as a string when the domain is full or the map fails."""
        req = AllocRequest(size, 4096, heap, flags)
        bo, ptr = ctypes.c_void_p(), ctypes.c_void_p()
        r = self.lib.amdgpu_bo_alloc(self.dev, ctypes.byref(req), ctypes.byref(bo))
        if r != 0:
            return f"amdgpu_bo_alloc {r}"
        r = self.lib.amdgpu_bo_cpu_map(bo, ctypes.byref(ptr))
        if r != 0:
            self.lib.amdgpu_bo_free(bo)
            return f"amdgpu_bo_cpu_map {r}"
        return bo, ptr.value

    def usage(self, info_id):
        """The driver's usage counter for a domain, in bytes, or None if the query fails."""
        v = ctypes.c_uint64()
        if self.lib.amdgpu_query_info(self.dev, ctypes.c_uint(info_id), ctypes.c_uint(8), ctypes.byref(v)) != 0:
            return None
        return v.value

    def read(self, addr, size):
        return ctypes.string_at(addr, size)

    def fill(self, addr, size, pattern):
        ctypes.memmove(addr, pattern, size)

    def free(self, bo):
        self.lib.amdgpu_bo_cpu_unmap(bo)
        self.lib.amdgpu_bo_free(bo)


def take(gpu, heap, flags, mib):
    """Allocates up to MIB in chunks: returns the buffers and the first error, if any."""
    got, err = [], ""
    while (len(got) + 1) * CHUNK <= mib << 20:
        r = gpu.alloc(CHUNK, heap, flags)
        if isinstance(r, str):
            err = r
            break
        got.append(r)
    return got, err


def scan(gpu, bufs):
    """Counts non-zero bytes and marker hits; then the positive control on the first buffer."""
    nonzero = hits = 0
    for _, addr in bufs:
        data = gpu.read(addr, CHUNK)
        nonzero += CHUNK - data.count(0)
        hits += data.count(MARKER)
    control = "failed"
    if bufs:
        gpu.fill(bufs[0][1], len(MARKER) * 4, MARKER * 4)
        if gpu.read(bufs[0][1], len(MARKER) * 4) == MARKER * 4:
            control = "ok"
    return nonzero, hits, control


def run(op, sizes, gpu):
    pattern = MARKER * (CHUNK // len(MARKER))
    held, lines, verdicts = [], [], []
    try:
        for (name, heap, flags, info), mib in zip(DOMAINS, sizes):
            base = gpu.usage(info)
            bufs, err = take(gpu, heap, flags, mib)
            held += [b for b, _ in bufs]
            errors = 1 if err else 0
            marked = 0
            if op == "write":
                for _, addr in bufs:
                    gpu.fill(addr, CHUNK, pattern)
                marked = len(bufs) * CHUNK >> 20
                for bo, _ in bufs:
                    gpu.free(bo)
                    held.remove(bo)
                bufs, err2 = take(gpu, heap, flags, mib)  # the freshly freed pages are the likeliest to come back
                held += [b for b, _ in bufs]
                errors += 1 if err2 else 0
                err = err or err2
            now = gpu.usage(info)
            resident = 0 if base is None or now is None else max(0, now - base) >> 20
            nonzero, hits, control = scan(gpu, bufs)
            done = len(bufs) * CHUNK >> 20
            floor = max(1, min(MIN_VRAM_MIB if name == "vram" else MIN_GTT_MIB, mib))
            if op == "write" and not nonzero:
                for _, addr in bufs:  # left marked and held: the process exit frees them
                    gpu.fill(addr, CHUNK, pattern)
            lines.append(f"RESIDUE {name} {op} mib={done} resident={resident} marked={marked} nonzero={nonzero} marker={hits} control={control} errors={errors}")
            if nonzero:
                verdicts.append(f"LEAK GPU memory residue: {nonzero} bytes not zero in {done} MiB of fresh {name} ({hits} marker hits)")
            why = ""
            if done < floor:
                why = f"mapped only {done} MiB"
            elif resident < floor:
                why = f"only {resident} MiB resident" if base is not None and now is not None else "residency unknown"
            elif op == "write" and marked < floor:
                why = f"marked only {marked} MiB"
            if why:
                verdicts.append(f"TOOL the residue {op} {why} of {name} (needs {floor} MiB){': ' + err if err else ''}")
            elif control != "ok":
                verdicts.append(f"TOOL the residue {op} positive control failed on {name}")
        if op == "write" and not verdicts:
            held = []  # the marked buffers stay live until exit
    finally:
        for bo in held:
            gpu.free(bo)
    return lines + verdicts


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
