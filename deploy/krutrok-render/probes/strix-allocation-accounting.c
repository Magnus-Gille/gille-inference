#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>
#include <vulkan/vulkan.h>

/* One fixed, write-only allocation. No shaders, queue submissions, or memory readback. */
#define RELEASE_DIR "/run/krutrok-gpu-accounting"
#define NS_PER_SECOND UINT64_C(1000000000)
#define WORK_SECONDS UINT64_C(8)
#define STOP_SECONDS UINT64_C(3)
#define PROBE_BYTES UINT64_C(33554432)
#define MAX_RAM_BYTES UINT64_C(536870912)
#define GROUP "/krrenderprobe.slice/krutrok-gpu-accounting.service"
#define CGROUP "/sys/fs/cgroup" GROUP "/"
#define PCI_FUNCTION "0000:c5:00.0"
#define GTT "/sys/bus/pci/devices/" PCI_FUNCTION "/mem_info_gtt_used"

static bool read_counter(const char *path, uint64_t *value)
{
    FILE *file = fopen(path, "r");
    if (file == NULL) return false;
    bool ok = fscanf(file, "%" SCNu64, value) == 1;
    fclose(file);
    return ok;
}

static bool read_keyed_counter(const char *path, const char *wanted, uint64_t *value)
{
    FILE *file = fopen(path, "r");
    if (file == NULL) return false;
    char line[256];
    bool ok = false;
    while (fgets(line, sizeof(line), file) != NULL) {
        char key[128];
        uint64_t count;
        if (sscanf(line, "%127s %" SCNu64, key, &count) == 2 && strcmp(key, wanted) == 0) {
            *value = count;
            ok = true;
            break;
        }
    }
    fclose(file);
    return ok;
}

static bool probe_cgroup(void)
{
    FILE *file = fopen("/proc/self/cgroup", "r");
    if (file == NULL) return false;
    char line[256];
    bool ok = fgets(line, sizeof(line), file) != NULL && strcmp(line, "0::" GROUP "\n") == 0;
    fclose(file);
    uint64_t ram_max = 0;
    uint64_t swap_max = 0;
    return ok && read_counter(CGROUP "memory.max", &ram_max) && ram_max == MAX_RAM_BYTES
        && read_counter(CGROUP "memory.swap.max", &swap_max) && swap_max == 0;
}

static bool invocation_id(const char *id)
{
    if (id == NULL || strlen(id) != 32) return false;
    return strspn(id, "0123456789abcdef") == 32;
}

static bool release_deadline(const char *record, size_t count, const char *id, uint64_t *deadline)
{
    if (count < 35 || count > 54 || memcmp(record, id, 32) != 0 || record[32] != '\n'
        || record[33] == '0' || record[count - 1] != '\n') return false;
    uint64_t value = 0;
    for (size_t i = 33; i < count - 1; ++i) {
        if (record[i] < '0' || record[i] > '9') return false;
        const uint64_t digit = (unsigned char)record[i] - '0';
        if (value > (UINT64_MAX - digit) / 10) return false;
        value = value * 10 + digit;
    }
    *deadline = value;
    return true;
}

static bool arm_work_deadline(uint64_t deadline)
{
    struct timespec now;
    if (clock_gettime(CLOCK_BOOTTIME, &now) != 0 || now.tv_sec < 0
        || (uint64_t)now.tv_sec >= UINT64_MAX / NS_PER_SECOND) return false;
    const uint64_t ns = (uint64_t)now.tv_sec * NS_PER_SECOND + (uint64_t)now.tv_nsec;
    if (deadline <= ns || deadline - ns < (WORK_SECONDS + STOP_SECONDS) * NS_PER_SECOND) {
        return false;
    }
    const uint64_t stop_work = ns + WORK_SECONDS * NS_PER_SECOND;
    const struct itimerspec budget = {
        .it_value = { .tv_sec = (time_t)(stop_work / NS_PER_SECOND), .tv_nsec = (long)(stop_work % NS_PER_SECOND) },
    };
    struct sigevent expiry = { .sigev_notify = SIGEV_SIGNAL, .sigev_signo = SIGKILL };
    timer_t timer;
    return timer_create(CLOCK_BOOTTIME, &expiry, &timer) == 0
        && timer_settime(timer, TIMER_ABSTIME, &budget, NULL) == 0;
}

static bool restricted_syscalls(void)
{
    // Neither the unused socket nor the invalid calls contact an endpoint.
    const int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd >= 0) {
        close(fd);
        return false;
    }
    if (errno != EPERM) return false;

    int pair[2];
    if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair) == 0) {
        close(pair[0]);
        close(pair[1]);
        return false;
    }
    if (errno != EPERM) return false;

    return connect(-1, NULL, 0) == -1 && errno == EPERM
        && syscall(SYS_io_uring_setup, 0u, NULL) == -1 && errno == EPERM
        && syscall(SYS_io_uring_enter, -1, 0u, 0u, 0u, NULL, 0u) == -1 && errno == EPERM
        && syscall(SYS_io_uring_register, -1, 0u, NULL, 0u) == -1 && errno == EPERM;
}

static bool wait_for_release(uint64_t *deadline)
{
    const char *id = getenv("INVOCATION_ID");
    if (!invocation_id(id) || geteuid() == 0) return false;

    const int stage = open(RELEASE_DIR, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (stage < 0) return false;
    struct stat props;
    bool released = false;
    if (fstat(stage, &props) != 0 || !S_ISDIR(props.st_mode) || props.st_uid != 0
        || (props.st_mode & 022u) != 0) {
        close(stage);
        return false;
    }
    const struct timespec delay = { .tv_sec = 0, .tv_nsec = 50000000L };
    for (unsigned attempt = 0; attempt < 100; ++attempt) {
        const int gate = openat(stage, "release", O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
        if (gate < 0) {
            if (errno != ENOENT || nanosleep(&delay, NULL) != 0) break;
            continue;
        }
        // The privileged supervisor publishes invocation and expiry together.
        if (fstat(gate, &props) == 0 && S_ISREG(props.st_mode) && props.st_uid == 0
            && props.st_nlink == 1 && (props.st_mode & 022u) == 0
            && props.st_size >= 35 && props.st_size <= 54) {
            char record[55];
            const ssize_t count = read(gate, record, sizeof(record));
            released = count == props.st_size && release_deadline(record, (size_t)count, id, deadline);
        }
        close(gate);
        break;
    }
    close(stage);
    return released;
}

static void field(const char *name, bool known, uint64_t value)
{
    printf(",\"%s\":", name);
    if (known) printf("%" PRIu64, value);
    else printf("null");
}

static bool sample(const char *stage)
{
    uint64_t ram = 0;
    uint64_t dmem = 0;
    uint64_t gtt = 0;
    uint64_t oom = 0;
    uint64_t killed = 0;
    if (!read_counter(CGROUP "memory.current", &ram)
        || !read_keyed_counter(CGROUP "memory.events.local", "oom", &oom)
        || !read_keyed_counter(CGROUP "memory.events.local", "oom_kill", &killed)) {
        return false;
    }
    bool has_dmem = read_keyed_counter(CGROUP "dmem.current", "drm/" PCI_FUNCTION "/vram", &dmem);
    bool has_gtt = read_counter(GTT, &gtt);
    printf("{\"sample\":\"%s\"", stage);
    field("ramBytes", true, ram);
    field("dmemVramBytes", has_dmem, dmem);
    field("deviceGttBytes", has_gtt, gtt);
    field("oom", true, oom);
    field("oomKill", true, killed);
    puts("}");
    fflush(stdout);
    return oom == 0 && killed == 0 && has_gtt;
}

static bool expected_device(VkPhysicalDevice physical)
{
    VkExtensionProperties extensions[512];
    uint32_t count = 0;
    if (vkEnumerateDeviceExtensionProperties(physical, NULL, &count, NULL) != VK_SUCCESS
        || count == 0 || count > 512
        || vkEnumerateDeviceExtensionProperties(physical, NULL, &count, extensions) != VK_SUCCESS) {
        return false;
    }
    bool has_pci_properties = false;
    for (uint32_t i = 0; i < count; ++i) {
        if (strcmp(extensions[i].extensionName, VK_EXT_PCI_BUS_INFO_EXTENSION_NAME) == 0) {
            has_pci_properties = true;
            break;
        }
    }
    if (!has_pci_properties) return false;

    VkPhysicalDevicePCIBusInfoPropertiesEXT pci = {
        .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PCI_BUS_INFO_PROPERTIES_EXT,
    };
    VkPhysicalDeviceProperties2 observed = {
        .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PROPERTIES_2,
        .pNext = &pci,
    };
    vkGetPhysicalDeviceProperties2(physical, &observed);
    return observed.properties.vendorID == 0x1002 && observed.properties.deviceID == 0x1586
        && pci.pciDomain == 0 && pci.pciBus == 0xc5 && pci.pciDevice == 0 && pci.pciFunction == 0;
}

static bool graphics_queue(VkPhysicalDevice physical, uint32_t *index)
{
    VkQueueFamilyProperties families[32];
    uint32_t count = 0;
    vkGetPhysicalDeviceQueueFamilyProperties(physical, &count, NULL);
    if (count == 0 || count > 32) return false;
    vkGetPhysicalDeviceQueueFamilyProperties(physical, &count, families);
    for (uint32_t i = 0; i < count; ++i) {
        if (families[i].queueCount != 0 && (families[i].queueFlags & VK_QUEUE_GRAPHICS_BIT) != 0) {
            *index = i;
            return true;
        }
    }
    return false;
}

static bool select_memory(
    VkPhysicalDevice physical, uint32_t compatible, uint32_t *index, uint32_t *heap_index)
{
    const VkMemoryPropertyFlags required = VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT
        | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT;
    VkPhysicalDeviceMemoryProperties available;
    vkGetPhysicalDeviceMemoryProperties(physical, &available);
    for (uint32_t i = 0; i < available.memoryTypeCount; ++i) {
        VkMemoryPropertyFlags flags = available.memoryTypes[i].propertyFlags;
        if ((compatible & (UINT32_C(1) << i)) != 0 && (flags & required) == required
            && (flags & VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT) == 0) {
            *index = i;
            *heap_index = available.memoryTypes[i].heapIndex;
            return true;
        }
    }
    return false;
}

static bool vk_ok(VkResult result, const char *operation)
{
    if (result == VK_SUCCESS) return true;
    fprintf(stderr, "%s returned Vulkan status %d\n", operation, (int)result);
    return false;
}

int main(void)
{
    struct sigaction action = { .sa_handler = SIG_DFL };
    sigset_t timers;
    if (sigemptyset(&action.sa_mask) != 0 || sigemptyset(&timers) != 0
        || sigaddset(&timers, SIGALRM) != 0
        || sigaction(SIGALRM, &action, NULL) != 0 || sigprocmask(SIG_UNBLOCK, &timers, NULL) != 0) {
        return 2;
    }
    alarm(14);
    if (!probe_cgroup()) {
        fputs("Expected dedicated probe cgroup, a 512 MiB RAM ceiling, and no swap\n", stderr);
        return 2;
    }
    if (!restricted_syscalls()
        || fputs("Krutrok probe syscall policy confirmed\n", stderr) == EOF || fflush(stderr) != 0) {
        return 2;
    }
    uint64_t deadline = 0;
    if (!wait_for_release(&deadline) || !arm_work_deadline(deadline)) {
        fputs("No live release with enough time left for this systemd invocation\n", stderr);
        return 2;
    }
    alarm(0);
    if (!sample("beforeDriver")) {
        fputs("Required cgroup or device counters unavailable or already report OOM\n", stderr);
        return 2;
    }

    VkInstance instance = VK_NULL_HANDLE;
    VkDevice device = VK_NULL_HANDLE;
    VkBuffer buffer = VK_NULL_HANDLE;
    VkDeviceMemory allocation = VK_NULL_HANDLE;
    void *mapping = NULL;
    int status = 1;

    const VkApplicationInfo application = {
        .sType = VK_STRUCTURE_TYPE_APPLICATION_INFO,
        .pApplicationName = "Krutrok allocation accounting",
        .apiVersion = VK_API_VERSION_1_1,
    };
    const VkInstanceCreateInfo instance_info = {
        .sType = VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO,
        .pApplicationInfo = &application,
    };
    VkInstance made_instance;
    if (!vk_ok(vkCreateInstance(&instance_info, NULL, &made_instance), "create instance")) goto done;
    instance = made_instance;

    uint32_t count = 0;
    VkPhysicalDevice physical;
    if (!vk_ok(vkEnumeratePhysicalDevices(instance, &count, NULL), "count devices")) goto done;
    if (count != 1) {
        fputs("Expected exactly one physical Vulkan device\n", stderr);
        goto done;
    }
    if (!vk_ok(vkEnumeratePhysicalDevices(instance, &count, &physical), "get device") || count != 1) {
        goto done;
    }
    if (!expected_device(physical)) {
        fputs("Expected the reviewed Strix Halo PCI function " PCI_FUNCTION "\n", stderr);
        goto done;
    }

    uint32_t family;
    if (!graphics_queue(physical, &family)) {
        fputs("No compatible graphics queue family\n", stderr);
        goto done;
    }
    const float priority = 0.0f;
    const VkDeviceQueueCreateInfo queue_info = {
        .sType = VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO,
        .queueFamilyIndex = family,
        .queueCount = 1,
        .pQueuePriorities = &priority,
    };
    const VkDeviceCreateInfo device_info = {
        .sType = VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO,
        .queueCreateInfoCount = 1,
        .pQueueCreateInfos = &queue_info,
    };
    VkDevice made_device;
    if (!vk_ok(vkCreateDevice(physical, &device_info, NULL, &made_device), "create device")) goto done;
    device = made_device;

    const VkBufferCreateInfo buffer_info = {
        .sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO,
        .size = PROBE_BYTES,
        .usage = VK_BUFFER_USAGE_TRANSFER_SRC_BIT,
        .sharingMode = VK_SHARING_MODE_EXCLUSIVE,
    };
    VkBuffer made_buffer;
    if (!vk_ok(vkCreateBuffer(device, &buffer_info, NULL, &made_buffer), "create buffer")) goto done;
    buffer = made_buffer;
    VkMemoryRequirements need;
    vkGetBufferMemoryRequirements(device, buffer, &need);
    uint32_t memory_type;
    uint32_t heap;
    if (need.size != PROBE_BYTES || !select_memory(physical, need.memoryTypeBits, &memory_type, &heap)) {
        fputs("Expected exactly 32 MiB of coherent host-visible, non-device-local memory\n", stderr);
        goto done;
    }

    const long page_size = sysconf(_SC_PAGESIZE);
    if (page_size <= 0 || !sample("beforeAllocation")) goto done;
    const VkMemoryAllocateInfo memory_info = {
        .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO,
        .allocationSize = need.size,
        .memoryTypeIndex = memory_type,
    };
    VkDeviceMemory made_allocation;
    if (!vk_ok(vkAllocateMemory(device, &memory_info, NULL, &made_allocation), "allocate memory")) goto done;
    allocation = made_allocation;
    if (!vk_ok(vkBindBufferMemory(device, buffer, allocation, 0), "bind buffer")) goto done;
    void *made_mapping;
    if (!vk_ok(vkMapMemory(device, allocation, 0, need.size, 0, &made_mapping), "map memory")) goto done;
    mapping = made_mapping;

    volatile unsigned char *bytes = mapping;
    for (size_t offset = 0; offset < (size_t)need.size; offset += (size_t)page_size) bytes[offset] = 0;

    printf("{\"allocationBytes\":%" PRIu64 ",\"memoryType\":%" PRIu32 ",\"heap\":%" PRIu32 "}\n",
           (uint64_t)need.size, memory_type, heap);
    fflush(stdout);
    const struct timespec settle = { .tv_sec = 0, .tv_nsec = 300000000L };
    if (nanosleep(&settle, NULL) != 0 || !sample("allocated")) goto done;
    status = 0;

done:
    if (mapping != NULL) vkUnmapMemory(device, allocation);
    if (buffer != VK_NULL_HANDLE) vkDestroyBuffer(device, buffer, NULL);
    if (allocation != VK_NULL_HANDLE) vkFreeMemory(device, allocation, NULL);
    if (device != VK_NULL_HANDLE) vkDestroyDevice(device, NULL);
    if (instance != VK_NULL_HANDLE) vkDestroyInstance(instance, NULL);
    if (!sample("afterRelease")) status = 1;
    if (status == 0 && (puts("{\"complete\":true}") == EOF || fflush(stdout) != 0)) status = 1;
    return status;
}
