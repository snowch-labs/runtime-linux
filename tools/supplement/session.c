// SPDX-License-Identifier: MIT
// Private Linux x86-64 restore handshake. Run once before attaching any workspace.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/random.h>
#include <time.h>
#include <unistd.h>

static int take(const char *path, void *data, size_t length) {
    int file = -1;
    for (int attempt = 0; attempt < 400; ++attempt) {
        file = open(path, O_RDONLY | O_NOFOLLOW);
        if (file >= 0) break;
        if (errno != ENOENT) return -1;
        usleep(5000);
    }
    char extra;
    if (file < 0 || read(file, data, length) != (ssize_t)length ||
        read(file, &extra, 1) != 0 || close(file)) return -1;
    return unlink(path);
}

int main(void) {
    struct { unsigned char seed[32], nonce[16]; } packet;
    if (take("/mnt/host/fresh", &packet, sizeof packet)) return 1;
    int rng = open("/dev/urandom", O_WRONLY);
    // Linux RNDADDENTROPY and RNDRESEEDCRNG. Trust only this private browser.
    struct { int bits, length; unsigned char seed[32]; } input = {256,32,{0}};
    memcpy(input.seed, packet.seed, sizeof input.seed);
    explicit_bzero(packet.seed, sizeof packet.seed);
    int rc = ioctl(rng, _IOW('R',3,int[2]), &input);
    explicit_bzero(&input, sizeof input);
    if (rc || ioctl(rng, _IO('R',7), 0) || close(rng)) return 2;
    unsigned char probe[16];
    if (getrandom(probe, sizeof probe, GRND_NONBLOCK) != sizeof probe) return 3;
    explicit_bzero(probe, sizeof probe);

    puts("SESSION_TIME");
    fflush(stdout);
    int64_t ms;
    if (take("/mnt/host/wall", &ms, sizeof ms) ||
        ms < 1600000000000LL || ms > 4102444800000LL) return 4;
    struct timespec wall = {ms / 1000, ms % 1000 * 1000000};
    if (clock_settime(CLOCK_REALTIME, &wall) || clock_gettime(CLOCK_REALTIME, &wall)) return 5;
    printf("SESSION_OK %lld ", (long long)wall.tv_sec * 1000 + wall.tv_nsec / 1000000);
    for (size_t i = 0; i < sizeof packet.nonce; ++i) printf("%02x", packet.nonce[i]);
    puts("");
    return 0;
}
