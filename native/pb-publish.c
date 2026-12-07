#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/fs.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

/* Only names cross argv; both already-pinned parent directories cross FD 4/5.
 * There is deliberately no rename() fallback on old kernels or EXDEV. */
static int basename_only(const char *name) {
    return name[0] != '\0' && strcmp(name, ".") != 0 &&
           strcmp(name, "..") != 0 && strchr(name, '/') == NULL;
}

int main(int argc, char **argv) {
    int file_mode = argc == 4 && strcmp(argv[1], "--file") == 0;
    if (file_mode) { argv++; argc--; }
    struct stat source_parent, target_parent, source;
    if (argc != 3 || !basename_only(argv[1]) || !basename_only(argv[2])) return 1;
    if (fstat(4, &source_parent) != 0 || !S_ISDIR(source_parent.st_mode) ||
        source_parent.st_uid != geteuid() || (source_parent.st_mode & 077) != 0 ||
        fstat(5, &target_parent) != 0 || !S_ISDIR(target_parent.st_mode) ||
        fstatat(4, argv[1], &source, AT_SYMLINK_NOFOLLOW) != 0 ||
        (!file_mode && !S_ISDIR(source.st_mode)) ||
        (file_mode && (!S_ISREG(source.st_mode) || source.st_uid != geteuid() || source.st_nlink != 1 || (source.st_mode & 0777) != 0600 || target_parent.st_uid != geteuid() || (target_parent.st_mode & 077) != 0))) return 1;
    if (syscall(SYS_renameat2, 4, argv[1], 5, argv[2], RENAME_NOREPLACE) == 0) return 0;
    if (errno == EEXIST || errno == ENOTEMPTY) return 17;
    if (errno == EXDEV) return 18;
    return 1;
}
