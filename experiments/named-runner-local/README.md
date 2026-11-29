# Private named-runner prototype

From the repository root with Node 22.13+ on Linux, run:

```sh
node experiments/named-runner-local/main.mjs demo macbook
```

Use `mini` to choose the other synthetic runner. The portable driver simulates the guest
with a fixed, independently supervised process and a retained storage directory.
It runs the same placement, watchdog, handoff, and release code as Tart. The demo
cuts a result upload short, restarts the controller over a new private Unix socket,
retries the sealed bytes, and verifies the stable receipt. The controller records
one pending import with the accepted bytes. The prototype has no publishing worker.

Run all portable contract checks with one command:

```sh
node --test tests/named-runner-local/*.test.mjs
```

## Reconnect and release

Keep the exact `root`, `enrollment`, and `binding` JSON printed at admission.
Use only the owning Unix user and the same local filesystem and host. The root
must be canonical and mode 0700. Treat processes running as that user as trusted.
Start a replacement controller, using the printed root:

```sh
node experiments/named-runner-local/main.mjs serve "$ROOT"
```

For a native allocation append the exact `launch` string from the binding and the
absolute path of the compiled clock helper. Copy the printed Unix socket path to
`SOCKET` in a second terminal. Set `BINDING` and `ENROLLMENT` to the complete JSON
objects from the demo. The RPC takes one bounded JSON message per connection.

```sh
node experiments/named-runner-local/main.mjs rpc "$SOCKET" "{\"op\":\"status\",\"binding\":$BINDING}"
node experiments/named-runner-local/main.mjs export "$ROOT" "$ENROLLMENT" "$BINDING"
```

If the receipt is absent, retry `accept` with the same binding and the exported
JSON string as `bytes`. A cancellation that commits first blocks acceptance.
Cancellation after receipt commit returns the existing receipt.
The lease expires independently of the controller. A disconnect alone says
nothing about whether the guest stopped. After status reports `stopped`, grant
release separately and run the exact cleanup:

```sh
node experiments/named-runner-local/main.mjs rpc "$SOCKET" "{\"op\":\"release\",\"binding\":$BINDING}"
node experiments/named-runner-local/main.mjs delete "$ROOT" "$ENROLLMENT" "$BINDING"
```

Retry the same delete command if interrupted while status is `deleting`. Status
`deleted` confirms the journal recorded absence. Re-enrollment fences the old
generation and retains any old disk that still exists. If the supervisor itself
dies with an armed or running allocation, its process handle is lost and the
allocation remains fenced. Preserve that root for inspection. The prototype
has no automatic repair for ambiguous native stop evidence.

## Apple silicon Tart smoke

Use an Apple silicon Mac with Node 22.13+, Tart, and the Apple command line
developer tools already available. The smoke requires a pre-staged ARM64 Linux
Tart export and a signed manifest from an independently trusted fixture producer.
Provision that producer's Ed25519 public key as `authority.pem` in
`~/.autopod-named-runner-trust`, an owned 0700 directory in the account's actual
home. Establish trust in the producer's key separately from the archive handoff.
The launcher verifies the manifest against that key and checks the staged
archive against the approved digest before importing. It creates
a new mode-0700 Tart home for the exact allocation. The child gets a minimal
environment. On Tart 2.42.0, `/usr/bin/python3` opens an unnamed Unix datagram
socketpair and **execs** Tart with `--net-fd`; neither endpoint is forwarded.
The VM has a NIC, not a routed uplink. No shares; clipboard, USB accessories,
audio and graphics disabled. The only output channel used is `--serial`.
No fallback to default NAT. Import is `tart import <verified-staged-file> <name>`.

For approval without account trust, use [the qualification procedure](fixture/README.md).
`qualify` is a separate entry point: it requires the producer key pinned in the
reviewed candidate commit; `smoke` still requires the account authority. Neither
accepts a key alongside the manifest. If neither authority has been established,
stop before import. Do not create a key to pass.

The producer's JSON manifest contains `fixture` set to `hello-linux-v1`, `os` to
`linux`, `arch` to `arm64`, `format` to `tart-offline-v1`, and `sha256` to the
lowercase SHA-256 of the export. The detached signature is the 64 raw bytes
from signing the exact manifest file with the producer's Ed25519 key. Keep
that private key on the producer's side.

Replay on the exact reviewed candidate from a checkout that already contains
it. Set `CANDIDATE_SHA` to the full SHA from the worker summary,
`TART_BIN` to the absolute path of the trusted installed Tart executable,
`FIXTURE_ARCHIVE` to the absolute path of the export, and `FIXTURE_MANIFEST`
and `FIXTURE_SIGNATURE` to the absolute paths of the manifest and signature:

```sh
git switch --detach "$CANDIDATE_SHA" &&
test "$(git rev-parse HEAD)" = "$CANDIDATE_SHA" &&
CLOCK_DIR="$(mktemp -d /private/tmp/apnr-clock.XXXXXX)" &&
xcrun swiftc experiments/named-runner-local/continuous-clock.swift -o "$CLOCK_DIR/clock" &&
node experiments/named-runner-local/tart.mjs smoke macbook \
  "$TART_BIN" "$FIXTURE_ARCHIVE" "$FIXTURE_MANIFEST" "$FIXTURE_SIGNATURE" "$CLOCK_DIR/clock"
```

For the separately approved qualification lane, substitute `qualify` for `smoke`.
Keep the checkout clean at the reviewed commit for the entire run. The 120-second
lease includes staging/import; an ordinary offline DHCP timeout can exceed it.
Do not extend the lease as a workaround for an unsuitable image.

A native smoke pass prints a sealed result, the same receipt on replay, observed
stop, and retained disk custody. Verify explicit release using the commands
above. Native deployment, physical sleep, mini SSH, and native macOS workloads
are outside the portable results. The Linux clock reads boot ID and
`/proc/uptime`. The Mac clock helper uses the boot session UUID and
`mach_continuous_time`. Both keep lease arithmetic within a single host boot.
