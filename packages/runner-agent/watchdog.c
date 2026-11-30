#include "lease.h"

#include <inttypes.h>
#include <stdio.h>
#include <string.h>

int main(int argc, char **argv)
{
    struct ap_clock sample;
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
