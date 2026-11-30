#include "lease.h"

#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

struct fixture {
    int custody;
    pid_t child;
};

static enum ap_lifecycle_state start(void *resource)
{
    struct fixture *fixture = resource;
    fixture->child = fork();
    if (fixture->child < 0)
        return AP_GUEST_UNCERTAIN;
    if (fixture->child == 0) {
        close(STDIN_FILENO);
        int marker = openat(fixture->custody, "started", O_WRONLY | O_APPEND | O_CREAT, 0600);
        close(fixture->custody);
        if (marker < 0 || dprintf(marker, "%ld\n", (long)getpid()) < 0)
            _exit(1);
        close(marker);
        for (;;)
            pause();
    }
    return AP_GUEST_RUNNING;
}

static enum ap_lifecycle_state observe(void *resource)
{
    struct fixture *fixture = resource;
    if (fixture->child <= 0)
        return AP_GUEST_UNCERTAIN;
    pid_t result = waitpid(fixture->child, NULL, WNOHANG);
    if (result == 0 || (result < 0 && errno == EINTR))
        return AP_GUEST_RUNNING;
    fixture->child = -1;
    return result > 0 ? AP_GUEST_STOPPED : AP_GUEST_UNCERTAIN;
}

static enum ap_lifecycle_state stop_and_confirm(void *resource)
{
    struct fixture *fixture = resource;
    /* This single-threaded parent has never reaped this child, so the PID
     * cannot have been recycled. The channel cannot supply a PID. */
    if (fixture->child <= 0 ||
        (kill(fixture->child, SIGKILL) < 0 && errno != ESRCH))
        return AP_GUEST_UNCERTAIN;
    pid_t result;
    do {
        result = waitpid(fixture->child, NULL, 0);
    } while (result < 0 && errno == EINTR);
    fixture->child = -1;
    return result > 0 ? AP_GUEST_STOPPED : AP_GUEST_UNCERTAIN;
}

int main(int argc, char **argv)
{
    struct fixture fixture = { .custody = open(".", O_RDONLY | O_DIRECTORY), .child = -1 };
    struct ap_allocation allocation = {
        "device", "enrollment", "attempt", "allocation", "launch", "resource"
    };
    if (argc == 2 && strcmp(argv[1], "replacement") == 0)
        allocation.enrollment = "replacement";
    struct ap_tart_lifecycle lifecycle = { &fixture, start, observe, stop_and_confirm };
    return ap_guard_tart(STDIN_FILENO, fixture.custody, &allocation, &lifecycle);
}
