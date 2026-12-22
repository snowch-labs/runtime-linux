// SPDX-License-Identifier: MIT
// Runs one learner program on a terminal of its own, so that a lesson can
// type into it. The snapshot holds it built; after a normal boot, console.mjs
// sends this source to the guest and builds it there.
//
//   console start DIR BUDGET_MS OUTPUT_MAX WAIT_MS PROGRAM
//     start PROGRAM, then answer as `talk` does with no input
//   console talk DIR WAIT_MS < input     type the input, then answer
//   console eof DIR WAIT_MS              end the input (Ctrl+D), then answer
//   console interrupt DIR WAIT_MS        send SIGINT (Ctrl+C), then answer
//   console stop DIR                     stop the program, then answer
//   console check BUDGET_MS OUTPUT_MAX PROGRAM < sets
//     run PROGRAM once for each input set, typing one line each time it waits.
//     SIGINT or SIGTERM to the check stops the program and ends the check
//
// Answers are lines. `o BASE64` is output on the terminal, `e BASE64` standard
// error (check only: elsewhere it is on the terminal, in order). The last line
// of an answer, or of one set, is `STATE CODE MS`: MS is the time spent
// running, which leaves out the time spent waiting for input. STATE is
//   wait     blocked reading the terminal, with everything typed so far read
//   run      still running after WAIT_MS
//   exit     ended; CODE is its status, or 128 + the signal that ended it
//   time     stopped after running for BUDGET_MS
//   output   stopped after writing OUTPUT_MAX bytes
//   stop     stopped by `stop`, or by a signal to the check
//   gone     there is no program
//   skip     check only: not run, because an earlier set ended with `time` or `stop`
// A set is lines `i TEXT` (type TEXT and Enter), `z` (end the input) and `.`.
// The answer repeats each `i` as `i N`, and `z`, at the place it was typed.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

enum { FILE_MAX = 48 * 1024, STEP_MAX = 250 };

struct buffer { char *data; size_t size, room; };
static struct buffer out, err;

static struct {
    pid_t pid;
    int master, slave, err;          // err: -1, or the read end of a pipe
    char tty[64];
    long budget, limit, ran, total;  // ms and bytes
    long switches;                   // the program's own switches when we last typed
    int64_t seen;
    char state;                      // r running, w waiting, x t o s ended
    int code;
} p;

static int64_t now(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1000LL + t.tv_nsec / 1000000;
}

static void die(const char *what) {
    perror(what);
    exit(70);
}

static void ignore(int number) { (void)number; }

// Set by SIGINT or SIGTERM during a check.
static volatile sig_atomic_t stopping;
static void stop_check(int number) { stopping = number; }

static char *slurp(int fd, size_t *length) {
    size_t room = 4096, size = 0;
    char *data = malloc(room);
    for (;;) {
        ssize_t n = read(fd, data + size, room - size - 1);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;
        size += n;
        if (size + 1 == room && !(data = realloc(data, room *= 2))) die("realloc");
    }
    data[size] = 0;
    if (length) *length = size;
    return data;
}

static void put(int fd, const char *data, size_t size) {
    while (size) {
        ssize_t n = write(fd, data, size);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return;
        data += n;
        size -= n;
    }
}

static void base64(FILE *to, char tag, struct buffer *b) {
    static const char digit[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const unsigned char *d = (unsigned char *)b->data;
    size_t size = b->size;
    if (!size) return;
    fprintf(to, "%c ", tag);
    for (size_t i = 0; i < size; i += 3) {
        unsigned x = d[i], y = i + 1 < size ? d[i + 1] : 0, z = i + 2 < size ? d[i + 2] : 0;
        putc(digit[x >> 2], to);
        putc(digit[(x & 3) << 4 | y >> 4], to);
        putc(i + 1 < size ? digit[(y & 15) << 2 | z >> 6] : '=', to);
        putc(i + 2 < size ? digit[z & 63] : '=', to);
    }
    putc('\n', to);
    b->size = 0;
}

// Whether the program is blocked in read() on its terminal.
static int blocked(void) {
    char path[64], text[128], link[64];
    unsigned long fd;
    snprintf(path, sizeof path, "/proc/%d/syscall", (int)p.pid);
    int file = open(path, O_RDONLY | O_CLOEXEC);
    if (file < 0) return 0;
    ssize_t n = read(file, text, sizeof text - 1);
    close(file);
    if (n <= 0) return 0;
    text[n] = 0;
    // On x86-64, read is system call 0. A program that is not blocked shows "running".
    if (sscanf(text, "0 0x%lx", &fd) != 1) return 0;
    snprintf(path, sizeof path, "/proc/%d/fd/%lu", (int)p.pid, fd);
    n = readlink(path, link, sizeof link - 1);
    if (n <= 0) return 0;
    link[n] = 0;
    return !strcmp(link, p.tty);
}

// How often the program has given up the processor by itself. It goes up each
// time the program blocks, so it tells a new wait from the one that a line we
// have just typed is about to end.
static long switches(void) {
    char path[64], line[128];
    long count = -1;
    snprintf(path, sizeof path, "/proc/%d/status", (int)p.pid);
    FILE *file = fopen(path, "re");
    if (!file) return -1;
    while (fgets(line, sizeof line, file))
        if (sscanf(line, "voluntary_ctxt_switches: %ld", &count) == 1) break;
    fclose(file);
    return count;
}

static void launch(char *program, int apart) {
    int pipes[2] = {-1, -1};
    p.master = posix_openpt(O_RDWR | O_NOCTTY | O_CLOEXEC);
    if (p.master < 0 || grantpt(p.master) || unlockpt(p.master) || ptsname_r(p.master, p.tty, sizeof p.tty))
        die("terminal");
    // This end stays open: the terminal keeps the program's last output after it ends.
    p.slave = open(p.tty, O_RDWR | O_NOCTTY | O_CLOEXEC);
    if (p.slave < 0) die(p.tty);
    // One line at a time, as a terminal gives it, and end of input on Ctrl+D.
    // The page shows what is typed, so there is no echo. Nothing else is special.
    struct termios t;
    tcgetattr(p.slave, &t);
    t.c_iflag = 0;
    t.c_oflag = 0;
    t.c_lflag = ICANON;
    memset(t.c_cc, _POSIX_VDISABLE, sizeof t.c_cc);
    t.c_cc[VEOF] = 4;
    tcsetattr(p.slave, TCSANOW, &t);
    fcntl(p.master, F_SETFL, O_NONBLOCK);
    if (apart && pipe2(pipes, O_CLOEXEC)) die("pipe");
    fflush(stdout);
    p.pid = fork();
    if (p.pid < 0) die("fork");
    if (!p.pid) {
        struct rlimit limit = {FILE_MAX, FILE_MAX};
        setsid();
        ioctl(p.slave, TIOCSCTTY, 0);
        dup2(p.slave, 0);
        dup2(p.slave, 1);
        dup2(apart ? pipes[1] : p.slave, 2);
        setrlimit(RLIMIT_FSIZE, &limit);
        // The guest agent starts everything with SIGINT and SIGQUIT ignored.
        signal(SIGINT, SIG_DFL);
        signal(SIGQUIT, SIG_DFL);
        signal(SIGTERM, SIG_DFL);
        // If this helper is killed, the program goes too.
        prctl(PR_SET_PDEATHSIG, SIGKILL);
        signal(SIGPIPE, SIG_DFL);
        signal(SIGCHLD, SIG_DFL);
        execl(program, program, (char *)0);
        perror(program);
        _exit(127);
    }
    if (apart) close(pipes[1]);
    p.err = pipes[0];
    if (apart) fcntl(p.err, F_SETFL, O_NONBLOCK);
    p.state = 'r';
    p.ran = p.total = p.code = 0;
    p.switches = -1;
    p.seen = now();
    out.size = err.size = 0;
}

static int collect(int fd, struct buffer *b) {
    int any = 0;
    char part[4096];
    ssize_t n;
    while (fd >= 0 && p.total < p.limit && (n = read(fd, part, sizeof part)) > 0) {
        any = 1;
        if (p.total + n > p.limit) n = p.limit - p.total;
        p.total += n;
        if (b->size + n > b->room && !(b->data = realloc(b->data, b->room = b->size + n + 4096))) die("realloc");
        memcpy(b->data + b->size, part, n);
        b->size += n;
    }
    return any;
}

static int gather(void) {
    int a = collect(p.master, &out), b = collect(p.err, &err);
    return a | b;
}

static void finish(char state, int status) {
    if (state != 'x') {
        kill(-p.pid, SIGKILL);
        while (waitpid(p.pid, &status, 0) < 0 && errno == EINTR) ;
    }
    kill(-p.pid, SIGKILL);  // anything the program started
    p.state = state;
    p.code = WIFSIGNALED(status) ? 128 + WTERMSIG(status) : WEXITSTATUS(status);
    // The kernel passes terminal output on in the background: let it finish.
    for (int quiet = 0; quiet < 2 && p.total < p.limit;) {
        usleep(3000);
        quiet = gather() ? 0 : quiet + 1;
    }
    close(p.master);
    close(p.slave);
    if (p.err >= 0) close(p.err);
}

static int ended(void) { return p.state != 'r' && p.state != 'w'; }

// Look at the program once, after sleeping until it writes, until `also` has
// something to read, or for `ms`. Returns whether anything changed.
static int look(int also, int ms) {
    struct pollfd fds[] = {{p.master, POLLIN, 0}, {also, POLLIN, 0}, {p.err, POLLIN, 0}};
    int status = 0;
    if (!stopping) poll(fds, 3, ms);
    if (stopping) return finish('s', 0), 1;
    int64_t t = now(), step = t - p.seen;
    p.seen = t;
    // A long gap is this whole computer asleep, as when a phone is locked. It
    // is not time the program had.
    if (p.state == 'r') p.ran += step > STEP_MAX ? STEP_MAX : step;
    int wrote = gather();
    if (p.total >= p.limit) return finish('o', 0), 1;
    if (waitpid(p.pid, &status, WNOHANG) == p.pid) return finish('x', status), 1;
    if (p.state == 'r' && p.ran >= p.budget) return finish('t', 0), 1;
    if (wrote) {
        p.state = 'r';
        return 1;
    }
    if (p.state != 'r' || !blocked()) return 0;
    // Waiting: it has blocked again since the last line, that line is read,
    // and no output is still on its way.
    int left = 0;
    ioctl(p.slave, FIONREAD, &left);
    if (left || switches() == p.switches) return 0;
    for (int quiet = 0; quiet < 2; ++quiet) {
        usleep(3000);
        if (gather()) return 1;
    }
    if (!blocked()) return 0;
    p.state = 'w';
    return 1;
}

static void type(const char *data, size_t size) {
    if (ended() || !size) return;
    p.switches = switches();
    p.state = 'r';
    p.seen = now();
    put(p.master, data, size);
}

// Ctrl+C: to the group that has the terminal, as a terminal sends it.
static void interrupt(void) {
    if (ended()) return;
    pid_t group = tcgetpgrp(p.master);
    p.state = 'r';
    p.seen = now();
    kill(-(group > 0 ? group : p.pid), SIGINT);
}

// Follow the program until it waits or ends, or for `ms`.
static void follow(int ms) {
    int64_t until = now() + ms;
    for (int sleep = 2; !ended() && p.state != 'w' && now() < until;) {
        if (look(-1, sleep)) sleep = 2;
        else if (sleep < 40) sleep += sleep / 2 + 1;
    }
}

static void answer(FILE *to) {
    const char *name = p.state == 'w' ? "wait" : p.state == 'r' ? "run" : p.state == 'x' ? "exit" :
        p.state == 't' ? "time" : p.state == 'o' ? "output" : "stop";
    base64(to, 'o', &out);
    base64(to, 'e', &err);
    fprintf(to, "%s %d %ld\n", name, p.code, p.ran);
}

static struct sockaddr_un address(const char *dir) {
    struct sockaddr_un a = {.sun_family = AF_UNIX};
    snprintf(a.sun_path, sizeof a.sun_path, "%s/door", dir);
    return a;
}

// Send one request, a command letter, ms and input, and print the answer.
static int ask(const char *dir, char command, int ms, const char *data, size_t size) {
    struct sockaddr_un a = address(dir);
    int s = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (s < 0 || connect(s, (struct sockaddr *)&a, sizeof a)) {
        if (s >= 0) close(s);
        return 1;
    }
    char head[32];
    put(s, head, snprintf(head, sizeof head, "%c%d\n", command, ms));
    put(s, data, size);
    shutdown(s, SHUT_WR);
    char *reply = slurp(s, &size);
    close(s);
    if (command != 'q') put(1, reply, size);
    return size == 0;
}

static void serve(int door) {
    for (;;) {
        struct pollfd fd = {door, POLLIN, 0};
        // With nobody asking, the program still runs, and its time still counts.
        // An ended program is kept ten minutes for its last answer.
        if (!ended()) look(door, p.state == 'w' ? 1000 : 20);
        else if (!poll(&fd, 1, 600000)) return;
        int s = accept4(door, 0, 0, SOCK_CLOEXEC);
        if (s < 0) continue;
        size_t size;
        char *request = slurp(s, &size), *data = strchr(request, '\n');
        char command = request[0];
        int ms = atoi(request + 1);
        if (data && command == 'i') type(data + 1, size - (data + 1 - request));
        if (command == 'z') type("\4", 1);
        if (command == 'c') interrupt();
        if ((command == 's' || command == 'q') && !ended()) finish('s', 0);
        follow(ms);
        FILE *to = fdopen(s, "w");
        answer(to);
        fclose(to);
        free(request);
        if (ended()) return;
    }
}

static int start(const char *dir, char *program, int ms) {
    struct sockaddr_un a = address(dir);
    mkdir(dir, 0700);
    ask(dir, 'q', 0, "", 0);  // one program at a time
    unlink(a.sun_path);
    int door = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (door < 0 || bind(door, (struct sockaddr *)&a, sizeof a) || listen(door, 4)) die(a.sun_path);
    pid_t server = fork();
    if (server < 0) die("fork");
    if (!server) {
        setsid();
        int null = open("/dev/null", O_RDWR);
        for (int fd = 0; fd < 3; ++fd) dup2(null, fd);
        launch(program, 0);
        serve(door);
        // A newer program may have its own door here by now: leave that one.
        _exit(0);
    }
    close(door);
    return ask(dir, 'w', ms, "", 0);
}

static int check(char *program) {
    char *line, *rest = slurp(0, 0);
    int open = 0, typed = 0, slow = 0;
    struct sigaction stop = {.sa_handler = stop_check};
    sigaction(SIGINT, &stop, 0);
    sigaction(SIGTERM, &stop, 0);
    while ((line = strsep(&rest, "\n"))) {
        if (!*line) continue;
        if (slow) {
            // One loop that never ends is enough: do not wait for it again.
            // After an interrupt, nothing more runs.
            if (*line == '.') puts("skip 0 0");
            continue;
        }
        if (!open) {
            launch(program, 1);
            follow(1 << 30);
            open = 1;
            typed = 0;
        }
        if (*line == '.') {
            if (!ended()) {
                finish('s', 0);
                p.state = 'w';  // it asked for more than the set gives
            }
            answer(stdout);
            open = 0;
            slow = p.state == 't' || stopping;
        } else if (!ended()) {
            base64(stdout, 'o', &out);
            base64(stdout, 'e', &err);
            if (*line == 'z') {
                puts("z");
                type("\4", 1);
            } else {
                size_t size = strlen(line);
                printf("i %d\n", typed++);
                line[size] = '\n';
                type(line + 2, size - 1);
            }
            follow(1 << 30);
        }
    }
    return 0;
}

int main(int argc, char **argv) {
    struct sigaction child = {.sa_handler = ignore};
    sigaction(SIGCHLD, &child, 0);  // so that a program ending wakes poll()
    signal(SIGPIPE, SIG_IGN);
    const char *what = argc > 1 ? argv[1] : "";
    size_t size = 0;
    int missing = 1;
    if (!strcmp(what, "start") && argc == 7) {
        p.budget = atol(argv[3]);
        p.limit = atol(argv[4]);
        missing = start(argv[2], argv[6], atoi(argv[5]));
    } else if (!strcmp(what, "check") && argc == 5) {
        p.budget = atol(argv[2]);
        p.limit = atol(argv[3]);
        return check(argv[4]);
    } else if (!strcmp(what, "talk") && argc == 4) {
        char *data = slurp(0, &size);
        missing = ask(argv[2], 'i', atoi(argv[3]), data, size);
    } else if (!strcmp(what, "eof") && argc == 4) {
        missing = ask(argv[2], 'z', atoi(argv[3]), "", 0);
    } else if (!strcmp(what, "interrupt") && argc == 4) {
        missing = ask(argv[2], 'c', atoi(argv[3]), "", 0);
    } else if (!strcmp(what, "stop") && argc == 3) {
        missing = ask(argv[2], 's', 0, "", 0);
    } else {
        return 64;
    }
    if (missing) puts("gone 0 0");
    return 0;
}
