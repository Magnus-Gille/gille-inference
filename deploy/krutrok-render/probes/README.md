# Strix Halo GPU memory accounting probe

This is a one-shot measurement for INFER-562. The probe creates one 32 MiB non-device-local,
host-visible, host-coherent Vulkan allocation, touches it with zero writes, then frees it.
It never reads the allocation, runs a shader, or submits work to a queue. The Vulkan device,
DRM GTT counter, and cgroup device-memory counter must all name AMD PCI function
`0000:c5:00.0` (`1002:1586`). The approved launcher must verify which render node maps to
that function and use the pinned Radeon Vulkan ICD.

## Build-only verification

The probe builds on the target with the installed Vulkan headers and loader. Verify the source
SHA-256 before building and record the produced binary SHA-256. Compile and link without invoking
the output.

```sh
cc -std=c17 -O2 -Wall -Wextra -Werror -Wpedantic -Wformat=2 \
  -fstack-protector-strong -D_FORTIFY_SOURCE=3 -fPIE -pie -Wl,-z,relro,-z,now \
  strix-allocation-accounting.c -Wl,-l:libvulkan.so.1 -o strix-allocation-accounting
sha256sum strix-allocation-accounting.c strix-allocation-accounting
```

## Controlled evaluation

An owner-approved controlled-evaluation envelope and reviewed launcher are required before
execution. Bind the exact source, executable, Vulkan loader and ICD, host and launcher to the
receipt. Verify the following properties in the effective systemd unit before allowing the
program to run.

- Run once in `krrenderprobe.slice/krutrok-gpu-accounting.service` under a dedicated unprivileged
  identity. Its 512 MiB `MemoryMax` and zero `MemorySwapMax` are checked by the probe itself.
- Permit only the reviewed render node as a GPU device. Deny network and host sockets.
  Pass a clean environment with only required runtime settings. The unit receives no
  maintenance or model credentials.
- The program alarms after eight seconds. Set a 15-second systemd runtime backstop,
  `KillMode=control-group` and a three-second stop timeout. Stop and prove the cgroup empty
  before restoring inference, even if a controller disconnects.
- Record an independent exclusive drain and pre/post model, image and gateway health.
  Compare host OOM counters from outside the fixture and retain the startup, stop and restore receipts.
  Stop on missing evidence, unexpected device identity, allocation failure, timeout or health drift.

The probe emits separate JSON lines for pre-driver, before allocation, allocated and after
release. Compare the allocated sample with before allocation. The `ramBytes` counter is for
the probe cgroup. The `dmemVramBytes` counter is scoped to the VRAM region when available.
The `deviceGttBytes` counter is device-wide and concurrent activity makes its delta inconclusive.
A missing after-release sample requires an independent stop check.

This measures accounting for this allocation path. Rendering eligibility still needs an enforced
budget for the actual renderer, model-memory isolation, and a verified recovery path. An increase
in one counter alone does not establish an enforced limit. See
[Vulkan memory allocation](https://docs.vulkan.org/spec/latest/chapters/memory.html)
and the [Linux device memory controller](https://docs.kernel.org/admin-guide/cgroup-v2.html#dmem).
