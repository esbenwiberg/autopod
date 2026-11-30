#include "lease.h"

#include <inttypes.h>
#include <stdio.h>
#include <string.h>

int main(int argc, char **argv)
{
    struct ap_clock sample;
#ifdef AP_LINK_APPROVED_TART
    if (argc == 1) {
        struct ap_tart_bootstrap boot = { .control = -1, .custody = -1 };
        if (ap_bind_approved_tart(&boot) == 0)
            return ap_guard_tart(boot.control, boot.custody, &boot.allocation, &boot.lifecycle);
    }
#endif
    if (argc != 2 || strcmp(argv[1], "--check-clock") != 0) {
        fputs("REFUSED: no qualified Tart lifecycle linked\n", stderr);
        return AP_GUARD_REFUSED;
    }
    if (ap_clock_read(&sample) != 0) {
        fputs("REFUSED: sleep-inclusive boot clock unavailable\n", stderr);
        return AP_GUARD_REFUSED;
    }
#ifdef __APPLE__
    const char *clock = "mach_continuous_time/kern.bootsessionuuid";
#else
    const char *clock = "CLOCK_BOOTTIME/boot_id";
#endif
    printf("clock=%s boot=%s milliseconds=%" PRIu64 "\n", clock, sample.boot, sample.milliseconds);
    return 0;
}
