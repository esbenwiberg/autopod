#include "lease.h"

#include <stdio.h>
#include <string.h>

#ifdef __APPLE__
#include <mach/mach_time.h>
#include <sys/sysctl.h>
#elif defined(__linux__)
#include <time.h>
#endif

/* Same boot fence and sleep-inclusive time domain as the local runner proof.
 * The native watchdog samples directly without a subprocess on the stop path. */
int ap_clock_read(struct ap_clock *sample)
{
#ifdef __APPLE__
    size_t size = sizeof(sample->boot);
    mach_timebase_info_data_t scale;
    if (sysctlbyname("kern.bootsessionuuid", sample->boot, &size, NULL, 0) != 0 ||
        size != AP_BOOT_SIZE || sample->boot[size - 1] != '\0' ||
        mach_timebase_info(&scale) != KERN_SUCCESS || !scale.numer || !scale.denom)
        return -1;
    __uint128_t nanos = (__uint128_t)mach_continuous_time() * scale.numer / scale.denom;
    sample->milliseconds = (uint64_t)(nanos / 1000000);
#elif defined(__linux__)
    FILE *boot = fopen("/proc/sys/kernel/random/boot_id", "r");
    if (!boot)
        return -1;
    int read_ok = fgets(sample->boot, sizeof(sample->boot), boot) != NULL;
    int close_ok = fclose(boot) == 0;
    struct timespec time;
    if (!read_ok || !close_ok || clock_gettime(CLOCK_BOOTTIME, &time) != 0)
        return -1;
    sample->milliseconds = (uint64_t)time.tv_sec * 1000 + (uint64_t)time.tv_nsec / 1000000;
#else
    return -1;
#endif
    if (strlen(sample->boot) != AP_BOOT_SIZE - 1)
        return -1;
    for (size_t i = 0; i < AP_BOOT_SIZE - 1; ++i) {
        char ch = sample->boot[i];
        if (i == 8 || i == 13 || i == 18 || i == 23) {
            if (ch != '-')
                return -1;
        } else if (!strchr("0123456789abcdefABCDEF", ch)) {
            return -1;
        }
    }
    return 0;
}
