import Darwin

var boot = [CChar](repeating: 0, count: 64)
var size = boot.count
guard sysctlbyname("kern.bootsessionuuid", &boot, &size, nil, 0) == 0,
      size > 1, size <= boot.count, boot[size - 1] == 0 else {
    exit(1)
}
var scale = mach_timebase_info_data_t()
guard mach_timebase_info(&scale) == KERN_SUCCESS, scale.denom != 0 else {
    exit(1)
}
let millis = Double(mach_continuous_time()) * Double(scale.numer) / Double(scale.denom) / 1_000_000
print("\(String(cString: boot)) \(UInt64(millis))")
