#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/fs.h>
#include <stdio.h>
#include <stdlib.h>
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

static int rename_new(int source_fd, const char *source, const char *target) {
    if (syscall(SYS_renameat2, source_fd, source, 5, target, RENAME_NOREPLACE) == 0) return 0;
    if (errno == EEXIST || errno == ENOTEMPTY) return 17;
    if (errno == EXDEV) return 18;
    if (errno == ENOSPC || errno == EDQUOT) return 28;
    return 1;
}

static void remove_empty_workspace(const char *name, int fd) {
    struct stat opened, entry;
    if (fstat(fd, &opened) == 0 && opened.st_uid == geteuid() &&
        fstatat(5, name, &entry, AT_SYMLINK_NOFOLLOW) == 0 &&
        S_ISDIR(entry.st_mode) && entry.st_dev == opened.st_dev && entry.st_ino == opened.st_ino) {
        /* Never recursively remove entries through the shared parent. */
        (void)unlinkat(5, name, AT_REMOVEDIR);
    }
}

static int session(const char *payload, const char *target, const struct stat *target_parent) {
    /* mkdtemp allocates a new name for each operation; never adopt an existing
     * fixed workspace. FD6 pins the opened directory for the whole session. */
    char workspace_path[] = "/proc/self/fd/5/.proxmox-backup-restore-XXXXXX";
    umask(0077);
    if (mkdtemp(workspace_path) == NULL) return errno == ENOSPC || errno == EDQUOT ? 28 : 1;
    const char *name = strrchr(workspace_path, '/') + 1;
    int fd = openat(5, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    struct stat workspace;
    if (fd < 0) return 20;
    if (fstat(fd, &workspace) != 0 || workspace.st_uid != geteuid() ||
        workspace.st_dev != target_parent->st_dev) {
        remove_empty_workspace(name, fd); close(fd); return 20;
    }
    /* fnOS inherited Windows ACLs can mask mkdtemp's requested mode. Validate
     * the opened owner and current entry before setting private permissions.
     * Random allocation is not an atomic mkdir-and-open provenance guarantee. */
    struct stat entry;
    if (fstatat(5, name, &entry, AT_SYMLINK_NOFOLLOW) != 0 ||
        entry.st_dev != workspace.st_dev || entry.st_ino != workspace.st_ino ||
        fchmod(fd, 0700) != 0 || fstat(fd, &workspace) != 0) {
        remove_empty_workspace(name, fd); close(fd); return 20;
    }
    if (workspace.st_uid != geteuid() || workspace.st_dev != target_parent->st_dev ||
        (workspace.st_mode & 07777) != 0700) {
        remove_empty_workspace(name, fd); close(fd); return 20;
    }
    if (fd != 6) {
        if (dup2(fd, 6) != 6) { close(fd); return 1; }
        close(fd);
    }
    if (dprintf(1, "ready %s\n", name) != (int)strlen(name) + 7) {
        remove_empty_workspace(name, 6); return 1;
    }
    char confirmation;
    if (read(0, &confirmation, 1) != 1 || confirmation != 'P') {
        remove_empty_workspace(name, 6); return 1;
    }
    struct stat contents;
    int result = 1;
    if (fstatat(6, payload, &contents, AT_SYMLINK_NOFOLLOW) == 0 &&
        S_ISDIR(contents.st_mode) && contents.st_uid == geteuid() &&
        (contents.st_mode & 07777) == 0700) result = rename_new(6, payload, target);
    char response[32];
    int length = snprintf(response, sizeof(response), "result %d\n", result);
    remove_empty_workspace(name, 6);
    if (length <= 0 || write(1, response, (size_t)length) != length) return 1;
    return result;
}

int main(int argc, char **argv) {
    int session_mode = argc == 4 && strcmp(argv[1], "--session") == 0;
    int file_mode = argc == 4 && strcmp(argv[1], "--file") == 0;
    if (file_mode || session_mode) { argv++; argc--; }
    struct stat source_parent, target_parent, source;
    if (argc != 3 || !basename_only(argv[1]) || !basename_only(argv[2])) return 1;
    if (fstat(4, &source_parent) != 0 || !S_ISDIR(source_parent.st_mode) ||
        source_parent.st_uid != geteuid() || (source_parent.st_mode & 077) != 0 ||
        fstat(5, &target_parent) != 0 || !S_ISDIR(target_parent.st_mode)) return 1;
    if (session_mode) return session(argv[1], argv[2], &target_parent);
    if (fstatat(4, argv[1], &source, AT_SYMLINK_NOFOLLOW) != 0 ||
        (!file_mode && !S_ISDIR(source.st_mode)) ||
        (file_mode && (!S_ISREG(source.st_mode) || source.st_uid != geteuid() || source.st_nlink != 1 || (source.st_mode & 0777) != 0600 || target_parent.st_uid != geteuid() || (target_parent.st_mode & 077) != 0))) return 1;
    return rename_new(4, argv[1], argv[2]);
}
