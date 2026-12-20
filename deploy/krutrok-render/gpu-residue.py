#!/usr/bin/python3 -I
"""GPU memory residue check for the GPU probe (INFER-633). Runs as krutrok-job inside the GPU
sandbox, in an art session window, after the gateway has unloaded its models.

  gpu-residue.py scan  VRAM_MIB GTT_MIB [CAPTURE]   allocate fresh buffers, never write them, and count bytes
                                          that are not zero (and the marker below)
  gpu-residue.py write VRAM_MIB GTT_MIB [CAPTURE]   fill fresh buffers with the marker, free them, allocate the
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
    this process's buffers. Each checkpoint (after filling for write, after allocating, after the
    scan has touched every page, after the final marking) reads both regions in one snapshot;
    the smallest growth counts, and a finished region's residency must never fall below its last
    checked value (a buffer moving between regions would be credited to the wrong batch). If the
    driver does not report it, the result is inconclusive.
A LEAK line is printed (and flushed) as soon as a scan finds it, before any further GPU work.
Verdict lines go to stdout (the probe's result stream, no relay in between) and, when CAPTURE is
given, are appended to that file too, which the caller parses: the same lines for both.
Output, one line per domain, then any verdict lines:
  RESIDUE <domain> <op> mib=<n> resident=<n> marked=<n> nonzero=<bytes> marker=<hits> control=ok|failed errors=<n>
  LEAK GPU memory residue: ...      (a scan found bytes that are not zero)
  INCONCLUSIVE ...                  (covered too little, or residency unknown or unattributable)
  TOOL ...                          (the check could not run, or the positive control failed)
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

    def snapshot(self):
        """This process's resident memory per region ({"vram": bytes, "gtt": bytes}) from one read of
        the DRM fdinfo of the render node it opened; None if the driver does not report both."""
        try:
            with open(f"/proc/self/fdinfo/{self.fd}") as f:
                text = f.read()
        except OSError:
            return None
        snap = {r: fdinfo_resident(text, r) for r in ("vram", "gtt")}
        return None if None in snap.values() else snap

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


def scan(gpu, bufs, on_dirty):
    """Counts non-zero bytes and marker hits (ON_DIRTY is called at the first dirty chunk, before
    any further GPU access); then the positive control on the first buffer."""
    nonzero = hits = 0
    for i, (_, addr) in enumerate(bufs):
        data = gpu.read(addr, CHUNK)
        dirty = CHUNK - data.count(0)
        if dirty and not nonzero:
            on_dirty(i, dirty)
        nonzero += dirty
        hits += data.count(MARKER)
    control = "failed"
    if bufs:
        gpu.fill(bufs[0][1], len(MARKER) * 4, MARKER * 4)
        if gpu.read(bufs[0][1], len(MARKER) * 4) == MARKER * 4:
            control = "ok"
    return nonzero, hits, control


def run(op, sizes, gpu, emit):
    """Emits RESIDUE/LEAK/TOOL lines through EMIT (a LEAK at once, before any further GPU work)."""
    pattern = MARKER * (CHUNK // len(MARKER))
    held, verdicts = [], []
    settled, moved = {}, []  # region -> last checked residency of a finished domain

    last = {}

    def checkpoint(name, base, when):
        """One snapshot: MiB NAME grew since BASE (None if unknown); finished regions must not fall."""
        snap = gpu.snapshot()
        last["snap"] = snap
        if snap is None:
            moved.append(f"residency unknown {when}")
            return None
        for region, value in settled.items():
            if snap[region] < value:
                moved.append(f"{region} residency fell {when}")
        return None if base is None else max(0, snap[name] - base) >> 20

    try:
        for (name, heap, flags), mib in zip(DOMAINS, sizes):
            floor = max(1, min(MIN_VRAM_MIB if name == "vram" else MIN_GTT_MIB, mib))
            first = gpu.snapshot()
            base = None if first is None else first[name]
            bufs, err = take(gpu, heap, flags, mib)
            held += [b for b, _ in bufs]
            errors = 1 if err else 0
            marked = 0
            seen = []  # residency readings; the smallest counts
            if op == "write":
                for _, addr in bufs:
                    gpu.fill(addr, CHUNK, pattern)
                marked = min(len(bufs) * CHUNK >> 20, checkpoint(name, base, f"while {name} was marked") or 0)
                for bo, _ in bufs:
                    gpu.free(bo)
                    held.remove(bo)
                bufs, err2 = take(gpu, heap, flags, mib)  # the freshly freed pages are the likeliest to come back
                held += [b for b, _ in bufs]
                errors += 1 if err2 else 0
                err = err or err2
            seen.append(checkpoint(name, base, f"before the {name} scan"))
            nonzero, hits, control = scan(gpu, bufs, lambda i, n: emit(
                f"LEAK GPU memory residue: {n} bytes not zero in chunk {i} of fresh {name} (first hit; totals follow)"))
            done = len(bufs) * CHUNK >> 20
            if nonzero:
                emit(f"LEAK GPU memory residue: {nonzero} bytes not zero in {done} MiB of fresh {name} ({hits} marker hits)")
            seen.append(checkpoint(name, base, f"during the {name} scan"))  # after every page was touched
            if op == "write" and not nonzero:
                for _, addr in bufs:  # left marked and held: the process exit frees them
                    gpu.fill(addr, CHUNK, pattern)
                seen.append(checkpoint(name, base, f"once {name} was marked for exit"))
            resident = None if None in seen else min(seen)
            if resident is not None and last.get("snap"):
                settled[name] = last["snap"][name]  # the last checked reading, never a fresh one
            emit(f"RESIDUE {name} {op} mib={done} resident={resident if resident is not None else 0} marked={marked} nonzero={nonzero} marker={hits} control={control} errors={errors}")
            why = ""
            if done < floor:
                why = f"mapped only {done} MiB"
            elif resident is None:
                why = "residency unknown"
            elif resident < floor:
                why = f"only {resident} MiB resident"
            elif op == "write" and marked < floor:
                why = f"marked only {marked} MiB"
            if bufs and control != "ok":  # attempted and failed: a tool failure, whatever the coverage
                verdicts.append(f"TOOL the residue {op} positive control failed on {name}")
            if why:  # the host may be healthy and just short of room: inconclusive, not a tool failure
                verdicts.append(f"INCONCLUSIVE the residue {op} {why} of {name} (needs {floor} MiB){': ' + err if err else ''}")
        checkpoint("vram", None, "before exit")
        if moved:
            verdicts.append(f"INCONCLUSIVE the residue {op} cannot attribute placement: {moved[0]}")
        if op == "write" and not verdicts:
            held = []  # the marked buffers stay live until exit
    finally:
        for bo in held:
            gpu.free(bo)
    for v in verdicts:
        emit(v)


def main(argv):
    if len(argv) not in (4, 5) or argv[1] not in ("scan", "write"):
        print("usage: gpu-residue.py scan|write VRAM_MIB GTT_MIB [CAPTURE]", file=sys.stderr)
        return 2
    capture = open(argv[4], "a") if len(argv) == 5 else None

    def emit(line):
        print(line, flush=True)
        if capture:
            capture.write(line + "\n")
            capture.flush()

    try:
        gpu = Amdgpu()
    except OSError as e:
        emit(f"TOOL the residue check cannot open the GPU: {str(e)[:150]}")
        return 0
    run(argv[1], (int(argv[2]), int(argv[3])), gpu, emit)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
