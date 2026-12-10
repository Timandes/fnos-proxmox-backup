#include <errno.h>
#include <sys/stat.h>
#include <unistd.h>

/* A private child creation mask must not alter the gateway's socket mask.
 * execv preserves PID and FD 3, so cancellation still targets the real CLI.
 * The absolute executable path is supplied only by trusted server code. */
int main(int argc, char **argv) {
    if (argc < 2 || argv[1][0] != '/') return 126;
    umask(0077);
    execv(argv[1], argv + 1);
    return errno == ENOENT ? 127 : 126;
}
