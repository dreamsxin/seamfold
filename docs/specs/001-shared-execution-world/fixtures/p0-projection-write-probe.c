#define _POSIX_C_SOURCE 200809L
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

static void check(int ok, const char *operation) {
    if (!ok) {
        perror(operation);
        exit(EXIT_FAILURE);
    }
}

static void overwrite(const char *path, char value, int mapped, int store, int sync) {
    int fd = open(path, O_RDWR);
    check(fd >= 0, "open");
    if (mapped) {
        volatile char *memory = mmap(NULL, 1, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
        check(memory != MAP_FAILED, "mmap");
        if (store) *memory = value;
        if (sync) check(msync((void *)memory, 1, MS_SYNC) == 0, "msync");
        check(munmap((void *)memory, 1) == 0, "munmap");
    } else {
        check(pwrite(fd, &value, 1, 0) == 1, "pwrite");
    }
    check(close(fd) == 0, "close");
}

int main(void) {
    overwrite("pwrite-same", 'a', 0, 1, 0);
    overwrite("mmap-same", 'a', 1, 1, 1);
    overwrite("mmap-change", 'b', 1, 1, 1);
    overwrite("mmap-same-no-sync", 'a', 1, 1, 0);
    overwrite("mmap-open-only", 'a', 1, 0, 0);
    overwrite("mmap-sync-only", 'a', 1, 0, 1);
    int fd = open("open-only", O_RDWR);
    check(fd >= 0 && close(fd) == 0, "open-only");
    check(unlink("recreated") == 0, "unlink");
    fd = open("recreated", O_WRONLY | O_CREAT | O_EXCL, 0600);
    check(fd >= 0 && write(fd, "a", 1) == 1 && close(fd) == 0, "recreate");
    return EXIT_SUCCESS;
}
