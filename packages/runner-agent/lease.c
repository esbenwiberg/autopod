#include "lease.h"

#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#define FRAME_SIZE 1024
#define POLL_MS 20
#define MIN_GRANT_MS 300
#define MAX_GRANT_MS 120000

struct grant {
    uint64_t sequence;
    uint64_t issued;
    uint64_t until;
};

struct channel {
    int fd;
    char frame[FRAME_SIZE];
    size_t length;
};

static volatile sig_atomic_t interrupted;

static void interrupt(int signal_number)
{
    (void)signal_number;
    interrupted = 1;
}

static int valid_id(const char *id)
{
    const char *allowed = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_:";
    return id && strlen(id) <= AP_ID_MAX && *id && id[strspn(id, allowed)] == '\0';
}

static int local_channel(int fd)
{
    struct stat input;
    int flags = fcntl(fd, F_GETFL);
    if (flags < 0 || fstat(fd, &input) != 0)
        return 0;
    if (S_ISFIFO(input.st_mode))
        return (flags & O_ACCMODE) == O_RDONLY;
    struct sockaddr_un local = {0};
    struct sockaddr_un peer = {0};
    socklen_t local_size = sizeof(local);
    socklen_t peer_size = sizeof(peer);
    int type;
    socklen_t type_size = sizeof(type);
    return S_ISSOCK(input.st_mode) &&
           getsockopt(fd, SOL_SOCKET, SO_TYPE, &type, &type_size) == 0 && type == SOCK_STREAM &&
           getsockname(fd, (struct sockaddr *)&local, &local_size) == 0 &&
           getpeername(fd, (struct sockaddr *)&peer, &peer_size) == 0 &&
           local.sun_family == AF_UNIX && peer.sun_family == AF_UNIX &&
           local.sun_path[0] == '\0' && peer.sun_path[0] == '\0' &&
           local_size <= offsetof(struct sockaddr_un, sun_path) &&
           peer_size <= offsetof(struct sockaddr_un, sun_path);
}

/* Read at most one frame per iteration so traffic cannot starve expiry.
 * EOF or a malformed frame takes priority over buffered grants. */
static int receive(struct channel *channel, int timeout)
{
    struct pollfd input = { .fd = channel->fd, .events = POLLIN };
    int ready = poll(&input, 1, timeout);
    if (interrupted || (ready < 0 && errno != EINTR) ||
        (input.revents & (POLLERR | POLLHUP | POLLNVAL)))
        return -1;
    if (ready <= 0)
        return 0;
    while (channel->length < sizeof(channel->frame) - 1) {
        char byte;
        ssize_t count = read(channel->fd, &byte, 1);
        if (count < 0 && (errno == EAGAIN || errno == EINTR))
            return 0;
        if (count != 1 || byte == '\0')
            return -1;
        channel->frame[channel->length++] = byte;
        if (byte == '\n') {
            channel->frame[channel->length] = '\0';
            channel->length = 0;
            return 1;
        }
    }
    return -1;
}

static int parse_grant(const char *frame, const char *binding, uint64_t now, struct grant *grant)
{
    size_t prefix = strlen(binding);
    if (strncmp(frame, binding, prefix) != 0)
        return -1;
    const char *numbers = frame + prefix;
    uint64_t values[3] = {0};
    for (size_t i = 0; i < 3; ++i) {
        if (*numbers < '0' || *numbers > '9')
            return -1;
        if (*numbers == '0' && numbers[1] >= '0' && numbers[1] <= '9')
            return -1;
        while (*numbers >= '0' && *numbers <= '9') {
            unsigned digit = (unsigned)(*numbers++ - '0');
            if (values[i] > (UINT64_MAX - digit) / 10)
                return -1;
            values[i] = values[i] * 10 + digit;
        }
        if (*numbers++ != (i == 2 ? '\n' : ' '))
            return -1;
    }
    *grant = (struct grant){values[0], values[1], values[2]};
    if (*numbers || grant->issued > now || now >= grant->until ||
        grant->until - grant->issued < MIN_GRANT_MS ||
        grant->until - grant->issued > MAX_GRANT_MS)
        return -1;
    return 0;
}

static int arm(int custody, const char *frame)
{
    /* A partial file also fences this slot. Only the controller can retire
     * the directory after exact release and positive proof of stop. */
    int file = openat(custody, "lease.arm", O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (file < 0)
        return -1;
    size_t length = strlen(frame);
    int saved = write(file, frame, length) == (ssize_t)length && fsync(file) == 0;
    int closed = close(file) == 0;
    return saved && closed && fsync(custody) == 0 ? 0 : -1;
}

static int live_sample(const char *boot, uint64_t *floor, const struct grant *grant)
{
    struct ap_clock sample;
    if (interrupted || ap_clock_read(&sample) != 0 || strcmp(boot, sample.boot) != 0 ||
        sample.milliseconds < *floor || sample.milliseconds >= grant->until)
        return 0;
    *floor = sample.milliseconds;
    return 1;
}

enum ap_guard_result ap_guard_tart(int control, int custody,
                                  const struct ap_allocation *expected,
                                  const struct ap_tart_lifecycle *tart)
{
    struct stat directory;
    struct sigaction action = { .sa_handler = interrupt };
    struct ap_clock initial;
    if (!expected || !tart || !tart->start || !tart->observe || !tart->stop_and_confirm ||
        !valid_id(expected->device) || !valid_id(expected->enrollment) ||
        !valid_id(expected->attempt) || !valid_id(expected->allocation) ||
        !valid_id(expected->launch) || !valid_id(expected->resource) ||
        !local_channel(control) ||
        fstat(custody, &directory) != 0 || !S_ISDIR(directory.st_mode) ||
        directory.st_uid != geteuid() || (directory.st_mode & 0777) != 0700 ||
        fcntl(control, F_SETFL, O_NONBLOCK) != 0 ||
        fcntl(control, F_SETFD, FD_CLOEXEC) != 0 ||
        fcntl(custody, F_SETFD, FD_CLOEXEC) != 0 ||
        sigemptyset(&action.sa_mask) != 0 || sigaction(SIGTERM, &action, NULL) != 0 ||
        sigaction(SIGINT, &action, NULL) != 0 || sigaction(SIGHUP, &action, NULL) != 0 ||
        ap_clock_read(&initial) != 0)
        return AP_GUARD_REFUSED;

    char binding[FRAME_SIZE];
    int length = snprintf(binding, sizeof(binding), "APLEASE1 %s %s %s %s %s %s %s ",
                          expected->device, expected->enrollment, expected->attempt,
                          expected->allocation, expected->launch, expected->resource, initial.boot);
    if (length < 0 || (size_t)length >= sizeof(binding))
        return AP_GUARD_REFUSED;

    struct channel channel = { .fd = control };
    int received;
    do {
        received = receive(&channel, POLL_MS);
    } while (received == 0);

    struct ap_clock now;
    struct grant active;
    if (received < 0 || ap_clock_read(&now) != 0 || strcmp(initial.boot, now.boot) != 0 ||
        now.milliseconds < initial.milliseconds ||
        parse_grant(channel.frame, binding, now.milliseconds, &active) != 0 ||
        active.sequence != 1 || arm(custody, channel.frame) != 0)
        return AP_GUARD_REFUSED;

    uint64_t floor = now.milliseconds;
    /* Require a quiet channel at launch. A queued cancel, partial frame or
     * supervisor disconnect observed during durable arm prevents execution. */
    if (receive(&channel, 0) != 0 || channel.length ||
        !live_sample(initial.boot, &floor, &active))
        return AP_GUARD_REFUSED;

    enum ap_lifecycle_state state = tart->start(tart->owned_resource);
    while (state == AP_GUEST_RUNNING) {
        if (!live_sample(initial.boot, &floor, &active))
            break;
        state = tart->observe(tart->owned_resource);
        if (state != AP_GUEST_RUNNING)
            break;
        uint64_t remaining = active.until - floor;
        received = receive(&channel, remaining < POLL_MS ? (int)remaining : POLL_MS);
        if (received < 0 || !live_sample(initial.boot, &floor, &active))
            break;
        if (received == 1) {
            struct grant renewal;
            if (parse_grant(channel.frame, binding, floor, &renewal) != 0 ||
                renewal.sequence <= active.sequence || renewal.issued < active.issued ||
                renewal.until <= active.until)
                break;
            active = renewal;
        }
    }

    if (state == AP_GUEST_STOPPED || tart->stop_and_confirm(tart->owned_resource) == AP_GUEST_STOPPED)
        return AP_GUARD_STOPPED;
    return AP_GUARD_UNCERTAIN;
}
