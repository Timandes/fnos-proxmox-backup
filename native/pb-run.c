#define _GNU_SOURCE
#include <sys/prctl.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <sys/stat.h>
#include <unistd.h>
#include <signal.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <errno.h>
#include <string.h>
#include <fcntl.h>
#include <sys/syscall.h>
#include <limits.h>

/* Own only this run. Subreaper adoption also catches descendants which change
 * process group; never search other users' processes by executable name. */
static volatile sig_atomic_t stopping;
static void stop(int sig) { (void)sig; stopping = 1; }
/* New glibc headers redirect GNU scanf/strtol to GLIBC_2.38 symbols.
 * Keep the existing helper ABI floor and reject overflowing PID values. */
static int pid_digit(int *value, int c) {
    if (c < '0' || c > '9' || *value > (INT_MAX - (c - '0')) / 10) return -1;
    *value = *value * 10 + (c - '0');
    return 0;
}
static int parse_pid(const char *text, pid_t *pid) {
    int value = 0;
    if (!*text) return -1;
    for (; *text; text++) if (pid_digit(&value, *text)) return -1;
    if (value <= 1) return -1;
    *pid = (pid_t)value;
    return 0;
}
static void kill_adopted(void) {
    char path[128];
    snprintf(path, sizeof(path), "/proc/self/task/%ld/children", (long)getpid());
    FILE *f = fopen(path, "r");
    if (!f) { stopping = 1; return; }
    int c, value = 0, digits = 0;
    while ((c = fgetc(f)) != EOF) {
        if (c == ' ' || c == '\n' || c == '\t') {
            if (digits && value > 1) kill((pid_t)value, SIGKILL);
            value = 0; digits = 0;
        } else {
            if (pid_digit(&value, c)) { stopping = 1; break; }
            digits = 1;
        }
    }
    if (c == EOF && !ferror(f) && digits && value > 1) kill((pid_t)value, SIGKILL);
    fclose(f);
}
/* Pin the exact process before authenticating it. A numeric PID must never
 * be signalled after a /proc identity check without this reuse protection. */
static int stop_existing(char **argv) {
    pid_t pid;
    if (parse_pid(argv[2], &pid)) return 64;
    int fd = (int)syscall(SYS_pidfd_open, pid, 0);
    if (fd < 0) return 73;
    char path[128], line[4096], boot[128];
    FILE *f = fopen("/proc/sys/kernel/random/boot_id", "r");
    if (!f) { close(fd); return 73; }
    if (!fgets(boot, sizeof(boot), f)) boot[0] = 0;
    fclose(f); boot[strcspn(boot, "\n")] = 0;
    snprintf(path, sizeof(path), "/proc/%ld/stat", (long)pid);
    f = fopen(path, "r");
    if (!f) { close(fd); return 73; }
    if (!fgets(line, sizeof(line), f)) line[0] = 0;
    fclose(f);
    char *tail = strrchr(line, ')');
    if (!tail || strcmp(boot, argv[4])) { close(fd); return 73; }
    char *save = NULL, *field = strtok_r(tail + 2, " ", &save);
    for (int i = 0; field && i < 19; i++) field = strtok_r(NULL, " ", &save);
    if (!field || strcmp(field, argv[3])) { close(fd); return 73; }
    int status = (int)syscall(SYS_pidfd_send_signal, fd, SIGTERM, NULL, 0);
    close(fd); return status ? 73 : 0;
}
int main(int argc, char **argv) {
    if (argc == 5 && !strcmp(argv[1], "--stop")) return stop_existing(argv);
    if (argc != 3) return 64;
    umask(0077);
    signal(SIGPIPE, SIG_IGN);
    signal(SIGTERM, stop); signal(SIGINT, stop); signal(SIGHUP, stop);
    pid_t parent = getppid();
    if (prctl(PR_SET_CHILD_SUBREAPER, 1) || prctl(PR_SET_PDEATHSIG, SIGTERM)) return 70;
    if (parent == 1 || getppid() != parent) return 71;
    int gate[2];
    if (pipe(gate)) return 70;
    pid_t worker = fork();
    if (worker < 0) return 70;
    if (!worker) {
        close(gate[1]); close(3); close(6);
        if (setpgid(0, 0)) _exit(70);
        char ack;
        if (read(gate[0], &ack, 1) != 1 || ack != 'A') _exit(71);
        close(gate[0]);
        if (dup2(4, 3) < 0 || dup2(5, 4) < 0) _exit(70);
        close(5);
        signal(SIGTERM, SIG_DFL); signal(SIGINT, SIG_DFL); signal(SIGHUP, SIG_DFL);
        execl(argv[1], argv[1], argv[2], (char *)NULL);
        _exit(127);
    }
    close(gate[0]); close(4); close(5);
    if (setpgid(worker, worker) && errno != EACCES && errno != ESRCH) stopping = 1;
    printf("{\"pgid\":%ld}\n", (long)worker); fflush(stdout);
    int released = 0, empty = 0, worker_reaped = 0;
    while (!empty) {
        struct pollfd fd = {.fd = 3, .events = POLLIN | POLLHUP};
        int n = poll(&fd, 1, 10);
        if (n < 0 && errno != EINTR) stopping = 1;
        if (n > 0 && fd.revents) {
            char cmd;
            ssize_t count = read(3, &cmd, 1);
            if (count != 1 || cmd != 'A' || released) stopping = 1;
            else {
                released = 1;
                if (write(gate[1], "A", 1) != 1) stopping = 1;
                close(gate[1]); gate[1] = -1;
            }
        }
        if (stopping) { if (!worker_reaped) kill(-worker, SIGKILL); kill_adopted(); }
        for (;;) {
            int status;
            pid_t reaped = waitpid(-1, &status, WNOHANG);
            if (reaped > 0) { if (reaped == worker) { stopping = 1; worker_reaped = 1; } continue; }
            if (reaped < 0 && errno == ECHILD) empty = 1;
            break;
        }
    }
    if (gate[1] >= 0) close(gate[1]);
    /* All adopted descendants reaped, plus no member remaining in the group. */
    if (kill(-worker, 0) == 0 || errno != ESRCH) return 72;
    if (write(6, "reaped\n", 7) != 7 || fsync(6)) return 74;
    close(6);
    puts("{\"exited\":true}"); fflush(stdout);
    return 0;
}
