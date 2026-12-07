#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/stat.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

/* No paths or user shares enter this helper. FDs 3..6 are verified owned roots.
 * Both a preflight and the destructive walk stay on their original mount IDs. */
static int identity(int fd, const char *name, struct statx *s) {
    if (statx(fd, name, AT_SYMLINK_NOFOLLOW | (name[0] ? 0 : AT_EMPTY_PATH),
              STATX_TYPE | STATX_INO | STATX_MNT_ID, s) != 0) return -1;
    return (s->stx_mask & STATX_MNT_ID) ? 0 : -1;
}
static int same(const struct stat *a, const struct stat *b) {
    return a->st_dev == b->st_dev && a->st_ino == b->st_ino;
}
static int walk(int fd, dev_t device, unsigned long long mount, int remove_entries, unsigned depth) {
    if (depth > 128) return -1;
    int scan = openat(fd, ".", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (scan < 0) return -1;
    DIR *dir = fdopendir(scan);
    if (!dir) { close(scan); return -1; }
    int result = 0;
    struct dirent *entry;
    errno = 0;
    while ((entry = readdir(dir)) != NULL) {
        if (!strcmp(entry->d_name,".") || !strcmp(entry->d_name,"..")) continue;
        struct stat before, after;
        struct statx sx;
        if (fstatat(fd,entry->d_name,&before,AT_SYMLINK_NOFOLLOW) != 0 ||
            before.st_dev != device || identity(fd,entry->d_name,&sx) != 0 || sx.stx_mnt_id != mount) { result=-1; break; }
        if (S_ISDIR(before.st_mode)) {
            int child = openat(fd,entry->d_name,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
            if (child < 0) { result=-1; break; }
            struct stat opened;
            int ok = fstat(child,&opened)==0 && same(&before,&opened) && opened.st_uid==geteuid();
            if (ok) ok = walk(child,device,mount,remove_entries,depth+1)==0;
            close(child);
            if (!ok || fstatat(fd,entry->d_name,&after,AT_SYMLINK_NOFOLLOW)!=0 || !same(&before,&after)) { result=-1; break; }
            if (remove_entries && unlinkat(fd,entry->d_name,AT_REMOVEDIR)!=0) { result=-1; break; }
        } else if (remove_entries && unlinkat(fd,entry->d_name,0)!=0) { result=-1; break; }
        errno=0;
    }
    if (!entry && errno) result=-1;
    closedir(dir);
    return result;
}
int main(int argc, char **argv) {
    int roots_only = argc==6 && strcmp(argv[1],"--roots")==0;
    if (roots_only) { argv++; argc--; }
    if (argc!=5) return 1;
    struct stat roots[4];
    struct statx ids[4];
    for (int i=0;i<4;i++) {
        unsigned long long device,inode; char tail;
        struct stat parent; struct statx parent_id;
        if (sscanf(argv[i+1],"%llu:%llu%c",&device,&inode,&tail)!=2 ||
            fstat(i+3,&roots[i])!=0 || !S_ISDIR(roots[i].st_mode) || roots[i].st_uid!=geteuid() ||
            (unsigned long long)roots[i].st_dev!=device || (unsigned long long)roots[i].st_ino!=inode ||
            identity(i+3,"",&ids[i])!=0 || fstat(i+7,&parent)!=0 || !S_ISDIR(parent.st_mode) ||
            identity(i+7,"",&parent_id)!=0 || parent.st_dev!=roots[i].st_dev || parent_id.stx_mnt_id!=ids[i].stx_mnt_id ||
            (!roots_only && walk(i+3,roots[i].st_dev,ids[i].stx_mnt_id,0,0)!=0)) return 1;
    }
    if (roots_only) return 0;
    for (int i=0;i<4;i++) if (walk(i+3,roots[i].st_dev,ids[i].stx_mnt_id,1,0)!=0 || fsync(i+3)!=0) return 1;
    return 0;
}
