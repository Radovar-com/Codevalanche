/* Linux-only fault fixture: inject ENOSPC only for this test's direct file or flag staging
 * descriptor. It never fills a shared volume or changes production code. */
#define _GNU_SOURCE
#define _LARGEFILE64_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <sys/uio.h>
#include <unistd.h>

static size_t accepted_bytes = 0;

static int matches_staging(int fd) {
    const char *target = getenv("ASTRA124_DISK_FULL_TARGET");
    if (!target) return 0;
    char descriptor[64], actual[PATH_MAX + 1];
    snprintf(descriptor, sizeof(descriptor), "/proc/self/fd/%d", fd);
    ssize_t length = readlink(descriptor, actual, PATH_MAX);
    if (length < 0) return 0;
    actual[length] = 0;
    size_t prefix = strlen(target);
    if (getenv("ASTRA127_DISK_FULL_DIRECT")) return strcmp(actual, target) == 0;
    /* desktop/bridge/durable-file-io.mjs stages as <target>.tmp.<pid>.<uuid>. */
    if (getenv("ASTRA127_DISK_FULL_DURABLE_TEMP"))
        return (size_t)length > prefix + 5 && strncmp(actual, target, prefix) == 0 && strncmp(actual + prefix, ".tmp.", 5) == 0;
    return (size_t)length > prefix + 4 && strncmp(actual, target, prefix) == 0
        && actual[prefix] == '.' && strcmp(actual + length - 4, ".tmp") == 0;
}

static void mark_enospc(void) {
    const char *marker = getenv("ASTRA124_DISK_FULL_MARKER");
    const char *owner = getenv("ASTRA124_DISK_FULL_OWNER");
    if (!marker || !owner) return;
    /* Direct syscalls keep the evidence write outside the intercepted path. */
    int fd = syscall(SYS_openat, AT_FDCWD, marker, O_WRONLY | O_CREAT | O_APPEND, 0600);
    if (fd < 0) return;
    syscall(SYS_write, fd, owner, strlen(owner));
    syscall(SYS_write, fd, ":ENOSPC\n", 8);
    syscall(SYS_close, fd);
}

static size_t allowance(size_t count) {
    const char *limit_text = getenv("ASTRA124_DISK_FULL_AFTER_BYTES");
    size_t limit = limit_text ? strtoul(limit_text, NULL, 10) : 0;
    return accepted_bytes >= limit ? 0 : (count < limit - accepted_bytes ? count : limit - accepted_bytes);
}

ssize_t write(int fd, const void *buffer, size_t count) {
    static ssize_t (*real_write)(int, const void *, size_t);
    if (!real_write) real_write = dlsym(RTLD_NEXT, "write");
    if (!matches_staging(fd)) return real_write(fd, buffer, count);
    size_t allowed = allowance(count);
    if (!allowed) { mark_enospc(); errno = ENOSPC; return -1; }
    ssize_t result = real_write(fd, buffer, allowed);
    if (result > 0) accepted_bytes += result;
    return result;
}

ssize_t pwrite(int fd, const void *buffer, size_t count, off_t offset) {
    static ssize_t (*real_pwrite)(int, const void *, size_t, off_t);
    if (!real_pwrite) real_pwrite = dlsym(RTLD_NEXT, "pwrite");
    if (!matches_staging(fd)) return real_pwrite(fd, buffer, count, offset);
    size_t allowed = allowance(count);
    if (!allowed) { mark_enospc(); errno = ENOSPC; return -1; }
    ssize_t result = real_pwrite(fd, buffer, allowed, offset);
    if (result > 0) accepted_bytes += result;
    return result;
}

ssize_t pwrite64(int fd, const void *buffer, size_t count, off64_t offset) {
    static ssize_t (*real_pwrite64)(int, const void *, size_t, off64_t);
    if (!real_pwrite64) real_pwrite64 = dlsym(RTLD_NEXT, "pwrite64");
    if (!matches_staging(fd)) return real_pwrite64(fd, buffer, count, offset);
    size_t allowed = allowance(count);
    if (!allowed) { mark_enospc(); errno = ENOSPC; return -1; }
    ssize_t result = real_pwrite64(fd, buffer, allowed, offset);
    if (result > 0) accepted_bytes += result;
    return result;
}

ssize_t writev(int fd, const struct iovec *vectors, int count) {
    static ssize_t (*real_writev)(int, const struct iovec *, int);
    if (!real_writev) real_writev = dlsym(RTLD_NEXT, "writev");
    if (!matches_staging(fd)) return real_writev(fd, vectors, count);
    if (count == 0) return 0;
    return write(fd, vectors[0].iov_base, vectors[0].iov_len);
}

ssize_t pwritev(int fd, const struct iovec *vectors, int count, off_t offset) {
    static ssize_t (*real_pwritev)(int, const struct iovec *, int, off_t);
    if (!real_pwritev) real_pwritev = dlsym(RTLD_NEXT, "pwritev");
    if (!matches_staging(fd)) return real_pwritev(fd, vectors, count, offset);
    if (count == 0) return 0;
    return pwrite(fd, vectors[0].iov_base, vectors[0].iov_len, offset);
}
