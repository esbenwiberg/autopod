# Runner allocation lease watchdog

The watchdog accepts one already-authorized allocation over an inherited local
channel and enforces a boot-bound execution deadline in its own process. It
retains a durable arm record even after confirmed stop. The controller owns
authorization, receipts, and release.

## Build and check

From the exact source checkout, use the system C compiler and archiver. The
build works offline and writes only to the chosen output directory.

```sh
sh packages/runner-agent/build.sh /tmp/autopod-runner-watchdog-build
/tmp/autopod-runner-watchdog-build/autopod-runner-watchdog --check-clock
node --test tests/runner-agent/lease-process.test.mjs
```

The products are `autopod-runner-watchdog` and `librunner-lease.a`. The library
exports `ap_guard_tart` and `ap_clock_read` through `lease.h`. The unconfigured
executable refuses lifecycle activation. A future approved integration can link
its trusted `ap_bind_approved_tart` bootstrap with `watchdog.c` compiled with
`-DAP_LINK_APPROVED_TART` and the library. It can also call `ap_guard_tart`
directly from its dedicated watchdog process. The portable fixture links that
same library from the tests and ships only as test source.

On macOS, use a clean checkout at the review SHA and an output directory outside
the checkout. The command checks native architecture and clock availability
and records the source SHA, product paths, and binary and archive digests.

```sh
sh packages/runner-agent/check-mac.sh FULL_REVIEW_SHA /tmp/autopod-runner-watchdog-mac
```

A successful command qualifies the build and clock probe only. Its final line
records the refusal to qualify Tart execution. The Linux tests demonstrate
real process stop on Linux. Native execution and awake/wake behavior require
separate evidence.

## Local controller contract

1. Authenticate and authorize externally, then pin device, enrollment,
   attempt, allocation, launch and one resource in trusted local startup
   state. Resolve the Tart resource and executable in the approved adapter
   before accepting grants. Keep the custody directory, capability descriptors,
   and lifecycle authority outside the guest. The directory must be owned by
   the watchdog UID with mode 0700. Durably establish it under its parent before
   handing it off. All supervisors for this resource must use the same pinned
   directory, including across restart. Recreating the directory to retry an
   ambiguous launch defeats the fence.
2. Create an unnamed Unix stream socketpair and pass exactly one endpoint to
   the dedicated watchdog. Exclusive possession of the other endpoint
   authenticates the local supervisor. Do not copy it to a monitor, guest,
   shell, Desktop process, or subprocess. Close inherited copies before any
   work runs. There is no listener or reconnect operation.
3. Send a single ASCII line below. Each identity token uses 1–128 characters
   from letters, digits, hyphen, underscore or colon. Use canonical unsigned
   decimal integers and a single ASCII space between fields.

   ```text
   APLEASE1 DEVICE ENROLLMENT ATTEMPT ALLOCATION LAUNCH RESOURCE BOOT SEQUENCE ISSUED_MS UNTIL_MS
   ```

   Sample the host clock with `ap_clock_read` or the packaged probe. Both
   timestamps refer to the current boot. Initial sequence is 1, interval is
   300–120000 milliseconds, and issue time cannot be in the future. The grant
   expires at `UNTIL_MS` exclusive. Later grants require the same binding and
   boot, a strictly greater sequence and deadline, and a nondecreasing issue
   time. The previous grant must still be live when a renewal is processed.
   Send the first grant alone. The arm file represents intent and must never
   be used as evidence that the guest started. Pace renewals after the
   adapter's trusted launch observation. A frame queued during arm prevents
   startup. There is no acknowledgment on the grant channel.
4. Cancel by closing the supervisor endpoint or sending `CANCEL\n`. The guard
   terminates the owned lifecycle on cancellation, channel loss, invalid or
   replayed renewal, clock failure/regression, or expiry. It samples
   `mach_continuous_time` on macOS and `CLOCK_BOOTTIME` on Linux. The loop
   checks at most 20 ms apart while scheduled, plus clock, channel, and driver
   work. Driver calls must be bounded. The deadline does not depend on
   wall-clock time, network reachability, or supervisor scheduling.

## Custody and failure behavior

- The guard atomically claims `lease.arm` with exclusive creation, writes the
  first grant, and syncs the file and directory before invoking start. A
  partial record, an existing record, or failure to write or sync refuses
  startup. Renewals are in memory. An existing arm permanently fences a new
  watchdog on that slot, independent of the recorded sequence or boot.
- A crash after arm and before confirmed stop leaves ambiguous custody. Keep
  the arm record and disk. Supervisor disconnect gives the guard a stop
  trigger. Watchdog disconnect or disappearance gives the controller no
  evidence of stop. A replacement process cannot adopt execution, stop by
  name or recorded PID, or restart the slot.
- Exit 0 means the driver positively observed stop. Exit 1 means activation
  was refused and supplies no evidence about prior execution in that slot.
  Exit 2 means the owned lifecycle could not be confirmed stopped. Process
  signals and missing status carry the same ambiguity as exit 2. Integrators
  must associate any exit evidence with the exact running watchdog and
  allocation. The guard never deletes. Any later deletion requires an exact
  receipt and release for that resource plus positive stop evidence.
- The typed Tart adapter must return only the state of its pinned lifecycle.
  Start must preserve exclusive ownership even when it reports uncertainty.
  Observe must distinguish actual guest termination from loss of output,
  controller connection, or wrapper exit. Stop must target that exact
  lifecycle and positively confirm it is incapable of further execution.
  No callback can accept a protocol-provided path, command, name, or PID.
- **Refused topology:** A killed, suspended or otherwise failed watchdog cannot
  run its stop path. A wrapper whose death or loss of contact leaves Tart or
  the VM running does not qualify. The portable child fixture proves stop
  while the watchdog runs and cannot qualify watchdog death. Before enabling
  a Tart integration, the owner must establish independent fail-stop on
  watchdog death or unavailability and verify bounded stop and wake behavior.
  An unqualified bootstrap must refuse launch.

Service installation, provisioning, remote APIs, controllers, UI, guest
commands, artifact deletion and physical-sleep testing are outside this package.
