#define _GNU_SOURCE
#include "cgroup_state.h"
#include "resource_limits.h"
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define SLICE "/sys/fs/cgroup/krrenderprobe.slice"
#define SERVICE "krutrok-gpu-accounting.service"

static const struct gi_resource_limits expected = {
    .memory_max_bytes = 536870912,
    .tasks_max = 24,
    .cpu = { .quota_us = 50000, .period_us = 100000 },
};

static int parse_identity_field(const char *text, uint64_t *value)
{
    char line[22];
    const int size = snprintf(line, sizeof(line), "%s\n", text);
    if (size < 0 || (size_t)size >= sizeof(line)) return -1;
    return gi_parse_cgroup_limit(line, (size_t)size, value);
}

static bool parse_binding(char **args, struct gi_cgroup_binding *binding)
{
    return parse_identity_field(args[0], &binding->device) == 0
        && parse_identity_field(args[1], &binding->inode) == 0 && binding->inode != 0;
}

static bool check_state(int fd, const struct gi_cgroup_binding *binding, bool populated)
{
    struct gi_cgroup_events state;
    return gi_read_bound_cgroup_events(fd, binding, &state) == 0
        && state.known && state.populated == populated && !state.frozen;
}

static bool check_direct_members(int fd, const struct gi_cgroup_binding *binding, uint64_t pid)
{
    const int procs = openat(fd, "cgroup.procs", O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (procs < 0) return false;
    struct stat identity;
    char actual[32];
    char expected_line[32];
    const int length = pid == 0 ? 0 : snprintf(expected_line, sizeof(expected_line), "%" PRIu64 "\n", pid);
    bool ok = fstat(procs, &identity) == 0 && S_ISREG(identity.st_mode) && identity.st_uid == 0
        && identity.st_nlink != 0 && (identity.st_mode & 022u) == 0
        && (uint64_t)identity.st_dev == binding->device && length >= 0;
    if (ok) {
        const ssize_t count = read(procs, actual, sizeof(actual));
        char extra;
        ok = count == length && memcmp(actual, expected_line, (size_t)length) == 0
            && read(procs, &extra, 1) == 0;
    }
    close(procs);
    return ok;
}

/* An owned probe has one service beneath its slice and no nested subgroups. */
static bool check_children(int fd, const struct gi_cgroup_binding *child)
{
    const int listing = openat(fd, ".", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (listing < 0) return false;
    DIR *dir = fdopendir(listing);
    if (dir == NULL) {
        close(listing);
        return false;
    }

    bool found_service = false;
    bool ok = false;
    for (;;) {
        errno = 0;
        const struct dirent *entry = readdir(dir);
        if (entry == NULL) {
            ok = errno == 0 && found_service == (child != NULL);
            break;
        }
        if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0) continue;
        struct stat identity;
        if (fstatat(fd, entry->d_name, &identity, AT_SYMLINK_NOFOLLOW) != 0) break;
        if (S_ISREG(identity.st_mode)) continue;
        if (!S_ISDIR(identity.st_mode) || found_service || child == NULL
            || strcmp(entry->d_name, SERVICE) != 0 || identity.st_nlink == 0
            || (uint64_t)identity.st_dev != child->device || (uint64_t)identity.st_ino != child->inode) {
            break;
        }
        found_service = true;
    }
    closedir(dir);
    return ok;
}

static bool check_prepared_population(int slice_fd, const struct gi_cgroup_binding *slice,
                                      int service_fd, const struct gi_cgroup_binding *service,
                                      uint64_t pid)
{
    return check_state(slice_fd, slice, true) && check_state(service_fd, service, true)
        && check_direct_members(slice_fd, slice, 0) && check_children(slice_fd, service)
        && check_direct_members(service_fd, service, pid) && check_children(service_fd, NULL);
}

static bool verify_service(int slice_fd, const struct gi_cgroup_binding *slice,
                           const struct gi_cgroup_binding *service, uint64_t pid)
{
    if (!check_state(slice_fd, slice, true)) return false;
    const int fd = openat(slice_fd, SERVICE, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return false;
    const bool ok = check_prepared_population(slice_fd, slice, fd, service, pid)
        && gi_verify_bound_resource_limits(fd, service, &expected) == 0
        && check_prepared_population(slice_fd, slice, fd, service, pid);
    close(fd);
    return ok;
}

int main(int argc, char **argv)
{
    const bool capture = argc == 2 && strcmp(argv[1], "capture-empty-slice") == 0;
    const bool prepared = argc == 7 && strcmp(argv[1], "verify-prepared-service") == 0;
    const bool stopped = argc == 4 && strcmp(argv[1], "verify-empty-slice") == 0;
    if (!capture && !prepared && !stopped) {
        fputs("Usage: verify-probe-cgroup capture-empty-slice | verify-empty-slice DEVICE INODE\n"
              "       verify-probe-cgroup verify-prepared-service SLICE_DEV SLICE_INODE "
              "SERVICE_DEV SERVICE_INODE MAIN_PID\n", stderr);
        return 2;
    }
    if (geteuid() != 0) {
        fputs("The trusted probe supervisor must run this check\n", stderr);
        return 2;
    }

    struct gi_cgroup_binding slice = {0};
    struct gi_cgroup_binding service = {0};
    uint64_t pid = 0;
    if ((!capture && !parse_binding(argv + 2, &slice))
        || (prepared && (!parse_binding(argv + 4, &service)
            || parse_identity_field(argv[6], &pid) != 0 || pid < 2 || pid > INT_MAX))) {
        fputs("Invalid trusted cgroup binding\n", stderr);
        return 2;
    }

    const int fd = open(SLICE, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) {
        fputs("Could not open the fixed probe slice\n", stderr);
        return 1;
    }
    bool ok;
    if (capture) {
        struct stat identity;
        ok = fstat(fd, &identity) == 0;
        if (ok) {
            slice.device = (uint64_t)identity.st_dev;
            slice.inode = (uint64_t)identity.st_ino;
            ok = check_state(fd, &slice, false);
        }
    } else if (prepared) {
        ok = verify_service(fd, &slice, &service, pid);
    } else {
        ok = check_state(fd, &slice, false);
    }
    close(fd);
    if (!ok) {
        fputs("Probe cgroup identity, population, or prepared limits could not be verified\n", stderr);
        return 1;
    }
    printf("{\"check\":\"%s\",\"sliceDevice\":%" PRIu64 ",\"sliceInode\":%" PRIu64,
           argv[1], slice.device, slice.inode);
    if (prepared) {
        printf(",\"serviceDevice\":%" PRIu64 ",\"serviceInode\":%" PRIu64 ",\"mainPid\":%" PRIu64,
               service.device, service.inode, pid);
    }
    puts("}");
    return 0;
}
