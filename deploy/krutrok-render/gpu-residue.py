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
    Residency is this process's own DRM client memory per region, from the driver's fdinfo for
    the opened render node (drm-resident-vram/gtt, or the older drm-memory-*): it grows only with
    this process's buffers, and is read after filling (write), after allocating and after the
    scan has touched every page; the smallest growth counts, so a buffer evicted mid-scan does
    not count. If the driver does not report it, the result is inconclusive.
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
# name (also the fdinfo region), AMDGPU_GEM_DOMAIN_*, AMDGPU_GEM_CREATE_CPU_ACCESS_REQUIRED for VRAM
DOMAINS = (("vram", 0x4, 0x1), ("gtt", 0x2, 0x0))
MIN_VRAM_MIB = 128
MIN_GTT_MIB = 1024


def fdinfo_resident(text, region):
    """drm-resident-REGION (or the older drm-memory-REGION) from DRM fdinfo text, in bytes."""
    units = {"": 1, "KiB": 1 << 10, "MiB": 1 << 20, "GiB": 1 << 30}
    found = {}
    for line in text.splitlines():
        key, _, val = line.partition(":")
        parts = val.split()
        if key in (f"drm-resident-{region}", f"drm-memory-{region}") and parts and parts[0].isdigit() \
                and (len(parts) == 1 or parts[1] in units):
            found[key] = int(parts[0]) * units[parts[1] if len(parts) > 1 else ""]
    return found.get(f"drm-resident-{region}", found.get(f"drm-memory-{region}"))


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

    def usage(self, region):
        """This process's resident memory in a region (vram, gtt), in bytes, from the DRM fdinfo of
        the render node it opened; None if the driver does not report it."""
        try:
            with open(f"/proc/self/fdinfo/{self.fd}") as f:
                return fdinfo_resident(f.read(), region)
        except OSError:
            return None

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


def grew(gpu, name, base):
    """MiB this process's resident memory in NAME grew since BASE, or None if unknown."""
    now = gpu.usage(name)
    return None if base is None or now is None else max(0, now - base) >> 20


def run(op, sizes, gpu):
    pattern = MARKER * (CHUNK // len(MARKER))
    held, lines, verdicts = [], [], []
    # The client's residency per region once a domain's phase is done. Each later reading checks
    # that none of it shrank: a buffer that moved between regions would otherwise be credited to
    # the wrong batch (VRAM evicted into GTT counts as GTT growth).
    settled, moved = {}, []

    def check_settled(when):
        for region, value in settled.items():
            now = gpu.usage(region)
            if now is None or now < value:
                moved.append(f"{region} residency fell {when}")

    try:
        for (name, heap, flags), mib in zip(DOMAINS, sizes):
            floor = max(1, min(MIN_VRAM_MIB if name == "vram" else MIN_GTT_MIB, mib))
            base = gpu.usage(name)
            bufs, err = take(gpu, heap, flags, mib)
            held += [b for b, _ in bufs]
            errors = 1 if err else 0
            marked = 0
            seen = []  # residency readings; the smallest counts
            if op == "write":
                for _, addr in bufs:
                    gpu.fill(addr, CHUNK, pattern)
                marked = min(len(bufs) * CHUNK >> 20, grew(gpu, name, base) or 0)  # marked where asked
                check_settled(f"while {name} was marked")
                for bo, _ in bufs:
                    gpu.free(bo)
                    held.remove(bo)
                bufs, err2 = take(gpu, heap, flags, mib)  # the freshly freed pages are the likeliest to come back
                held += [b for b, _ in bufs]
                errors += 1 if err2 else 0
                err = err or err2
            seen.append(grew(gpu, name, base))
            nonzero, hits, control = scan(gpu, bufs)
            seen.append(grew(gpu, name, base))  # after every page was touched
            check_settled(f"during the {name} scan")
            if op == "write" and not nonzero:
                for _, addr in bufs:  # left marked and held: the process exit frees them
                    gpu.fill(addr, CHUNK, pattern)
                seen.append(grew(gpu, name, base))  # still resident once marked for exit
            resident = None if None in seen else min(seen)
            done = len(bufs) * CHUNK >> 20
            settled[name] = gpu.usage(name)
            lines.append(f"RESIDUE {name} {op} mib={done} resident={resident if resident is not None else 0} marked={marked} nonzero={nonzero} marker={hits} control={control} errors={errors}")
            if nonzero:
                verdicts.append(f"LEAK GPU memory residue: {nonzero} bytes not zero in {done} MiB of fresh {name} ({hits} marker hits)")
            why = ""
            if done < floor:
                why = f"mapped only {done} MiB"
            elif resident is None:
                why = "residency unknown"
            elif resident < floor:
                why = f"only {resident} MiB resident"
            elif op == "write" and marked < floor:
                why = f"marked only {marked} MiB"
            if why:
                verdicts.append(f"TOOL the residue {op} {why} of {name} (needs {floor} MiB){': ' + err if err else ''}")
            elif control != "ok":
                verdicts.append(f"TOOL the residue {op} positive control failed on {name}")
        check_settled("before exit")
        if moved:
            verdicts.append(f"TOOL the residue {op} cannot attribute placement: {moved[0]}")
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
