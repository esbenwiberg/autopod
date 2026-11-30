#ifndef AUTOPOD_RUNNER_LEASE_H
#define AUTOPOD_RUNNER_LEASE_H

#include <stdint.h>

#define AP_BOOT_SIZE 37
#define AP_ID_MAX 128

struct ap_allocation {
    const char *device;
    const char *enrollment;
    const char *attempt;
    const char *allocation;
    const char *launch;
    const char *resource;
};

struct ap_clock {
    char boot[AP_BOOT_SIZE];
    uint64_t milliseconds;
};

enum ap_lifecycle_state {
    AP_GUEST_RUNNING,
    AP_GUEST_STOPPED,
    AP_GUEST_UNCERTAIN
};

/* Bound at construction to an exact pinned Tart resource. No protocol data
 * selects an executable or a path. See README for the qualification contract. */
struct ap_tart_lifecycle {
    void *owned_resource;
    enum ap_lifecycle_state (*start)(void *owned_resource);
    enum ap_lifecycle_state (*observe)(void *owned_resource);
    enum ap_lifecycle_state (*stop_and_confirm)(void *owned_resource);
};

enum ap_guard_result {
    AP_GUARD_STOPPED = 0,
    AP_GUARD_REFUSED = 1,
    AP_GUARD_UNCERTAIN = 2
};

int ap_clock_read(struct ap_clock *sample);

/* Call once in the dedicated watchdog process. control is the watchdog side
 * of an inherited unnamed Unix stream socketpair. The peer is held
 * exclusively by the local supervisor. custody is an
 * open, private resource-slot directory. Both descriptors are borrowed. */
enum ap_guard_result ap_guard_tart(int control, int custody,
                                  const struct ap_allocation *expected,
                                  const struct ap_tart_lifecycle *tart);

/* Trusted link-time bootstrap for the executable. Populate only from
 * supervisor-pinned local state. Return failure if fail-stop is unqualified. */
struct ap_tart_bootstrap {
    int control;
    int custody;
    struct ap_allocation allocation;
    struct ap_tart_lifecycle lifecycle;
};

int ap_bind_approved_tart(struct ap_tart_bootstrap *boot);

#endif
