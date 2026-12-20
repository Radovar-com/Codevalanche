#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <unistd.h>
#include <sys/syscall.h>
static void swap(const char *path) {
  const char *selected = getenv("CODEVALANCHE_TEST_READ_SWAP_PATH");
  if (!selected || strcmp(path, selected)) return;
  char held[8192];
  if (snprintf(held, sizeof(held), "%s.held", path) >= (int)sizeof(held)) return;
  unsetenv("CODEVALANCHE_TEST_READ_SWAP_PATH");
  syscall(SYS_renameat, AT_FDCWD, path, AT_FDCWD, held);
  syscall(SYS_symlinkat, held, AT_FDCWD, path);
}
int open64(const char *path, int flags, ...) {
  mode_t mode = 0;
  if (flags & O_CREAT) { va_list args; va_start(args, flags); mode = va_arg(args, int); va_end(args); }
  swap(path);
  return ((int (*)(const char *, int, ...))dlsym(RTLD_NEXT, "open64"))(path, flags, mode);
}
int open(const char *path, int flags, ...) {
  mode_t mode = 0;
  if (flags & O_CREAT) { va_list args; va_start(args, flags); mode = va_arg(args, int); va_end(args); }
  swap(path);
  return ((int (*)(const char *, int, ...))dlsym(RTLD_NEXT, "open"))(path, flags, mode);
}
