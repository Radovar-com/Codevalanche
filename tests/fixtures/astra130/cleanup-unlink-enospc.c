#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
int unlink(const char *name) {
    const char *target=getenv("CODEVALANCHE_TEST_UNLINK_ENOSPC_PATH");
    if(target && strcmp(name,target)==0){errno=ENOSPC;return -1;}
    int (*original)(const char *)=dlsym(RTLD_NEXT,"unlink");return original(name);
}
int unlinkat(int fd,const char *name,int flags) {
    const char *target=getenv("CODEVALANCHE_TEST_UNLINK_ENOSPC_PATH");
    if(target && strcmp(name,target)==0){errno=ENOSPC;return -1;}
    int (*original)(int,const char *,int)=dlsym(RTLD_NEXT,"unlinkat");return original(fd,name,flags);
}
