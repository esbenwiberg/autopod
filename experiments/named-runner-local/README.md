# Private named-runner prototype

## Gate 2 synthetic staging transport

From the repository root on Linux with Node 22.13+:

```sh
node experiments/named-runner-local/staging-demo.mjs --pass
node experiments/named-runner-local/staging-demo.mjs --fail
node --test tests/named-runner-local/staging-admission.test.mjs
node --test tests/named-runner-local/staging-recovery.test.mjs
node --test tests/named-runner-local/desktop-fixtures.test.mjs
```

The demo starts two child processes on demand in a temporary directory and
cleans up when it exits. The controller uses an owner-only Unix socket (0600,
inside a 0700 directory). Only the trusted parent can issue pairing codes,
submit work, revoke a device, read status, or authorize release through the
controller child's inherited IPC channel. The runner initiates the Unix
connection. It exchanges a one-use, 60-second code for a synthetic device ID
and credential, then authenticates each connection. The controller stores hashes
of the secrets, checks the device generation on every operation and disconnects
revoked sessions. The harness keeps the credential in memory across child
restarts. The trusted parent reads the current enrollment through admin
`device` and carries the selected `{ id, generation }` as `target` in admin
`submit`, together with the pinned job and submit key. An enrolled device can
receive queued work while offline. A fresh submission requires the exact active
enrollment. Replaying the same key, job and target returns the same attempt.
That key cannot select a different target.

Pairing a replacement creates a distinct identity and generation, even under
the same label. Keep the identity from the original selection when submitting
from a preview. A stale selection is rejected. Both unclaimed and allocated
attempts stay bound to their original target across reconnect and restart. The
replacement claims only attempts explicitly submitted to it with fresh keys.
Legacy rows without a submission target remain fenced and use `target: null`
in status. The production daemon does not load this experiment.
If a pairing reply is lost, the admin can read the current device ID through
the inherited channel, revoke that exact device, and issue a fresh code.

The single admitted capability is the synthetic `macbook` fixture with fixed
`pr-test-report-v1`, ARM64 image digest and the commit from NamedRunnerDesktop-v1.
The source digest identifies fixed synthetic bytes. The executor uses a
deterministic transcript and a simulated retained disk record in the runner's
SQLite journal. No repository checkout or command execution occurs. The controller
journal owns the bounded queue, one allocation slot per enrolled generation,
start fence, exact result bytes and receipt, release grant and deletion
confirmation. A lost start grant blocks
automatic execution. A completed runner journal can replay its exact bytes
until deletion. An unknown start holds the slot for that generation. Fenced
rows still count toward the journal limit and preserve any existing receipt
and custody state. After release, the runner can replay its local deletion record
if the controller or runner interrupted confirmation.

### Status samples for desktop integration

These are projections of the two demo `finished` snapshots onto
NamedRunnerDesktop-v1 fields. Receipt IDs are illustrative. The full snapshots
also include the submission `target`, allocation binding, `startUnresolved`
and `releaseAuthorized`.

```json
{
  "pass": {
    "sequence": 2,
    "status": "finished",
    "availability": "online",
    "outcome": "passed",
    "disk": "retained",
    "receipt": "bcc70fbe-0ec3-424c-b708-cb6275a9e8d8"
  },
  "fail": {
    "sequence": 2,
    "status": "finished",
    "availability": "online",
    "outcome": "failed",
    "disk": "retained",
    "receipt": "a26cc6de-3978-445b-9f0a-d8540a021391"
  }
}
```

Sequences increase within a controller journal across restarts. Offline
submissions report queued, pending and disk none. Start is fenced before the
runner executes, so disk none while running means custody is still unconfirmed.
`startUnresolved` stays true until stop evidence arrives. A failed check can
have a valid receipt. Release authorization leaves the displayed disk retained
until the matching deletion confirmation commits. Availability describes the
selected device session independently of the outcome. A fenced attempt reports
`revoked` even when a replacement is online.

For synthetic replay on the parent's Mac, use Node 22.13+ from the reviewed
commit. Set a short, canonical temporary path for the Unix socket:

```sh
TMPDIR=/private/tmp node --test tests/named-runner-local/staging-admission.test.mjs tests/named-runner-local/staging-recovery.test.mjs
TMPDIR=/private/tmp node experiments/named-runner-local/staging-demo.mjs --pass
TMPDIR=/private/tmp node experiments/named-runner-local/staging-demo.mjs --fail
```

The Linux proof covers local process crashes, bounded IPC, synthetic admission
and controller-owned recovery. It trusts the local Unix user and the enrolled
fixture process to report its fake execution and deletion honestly. It provides
no hosted TLS or ACL evidence, real device enrollment, macOS integration,
VM lifecycle proof, storage sanitization, or protection against host loss.

## Local custody prototype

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

## Opt-in repository check on Apple silicon

Install the reviewed candidate outside the selected checkout. Run its
`local-check.py` from the supplied local Git checkout with exactly one runner
ID (`macbook` or `mini`), a full local commit SHA, and the fixed check ID
`pr-test-report-v1`. The command leaves the selected checkout in place.

Use Tart 2.42.0, Homebrew Node with `node:sqlite`, Homebrew e2fsprogs, Xcode
command line tools, APFS, Docker Desktop at `~/.docker/run/docker.sock`, and
at least 24 GiB free. Pre-stage the local `linux/arm64` pilot image
`autopod-pilot/node22-pw:c424d5a21-arm64-1795979803`. The known manifest is
`sha256:439e75c3fc0a2c6ca620272d0b82786be3ef0c52af946b9da5c36376223d8b46`.
Containerd-backed host inspect can return that digest as its ID. The launcher
instead verifies the exported config bytes against
`sha256:54600abfa346b54cc533e5b61b0aaf6fa9c992ec26bc2ef0a1e7204c2f53c7c2`.
The guest validates its loaded image and runs by that immutable config ID.
Host preparation needs access to the pinned public Debian base and Docker
28.5.2 static distribution. It uses the stock login on a disconnected builder
console. The job boots a private copy with guest logins disabled and read-only
transfer media. The guest has no routed uplink or host shares.

The selector reads 13 fixed regular Git blobs with limits of 512 KiB per file
and 2 MiB total. The selected files are data on the Mac. Guest Docker runs
`/usr/local/bin/node --test scripts/check-pr-test-report.test.mjs` by immutable
image ID with `--pull=never`. It uses a read-only root and source, disabled
network, UID/GID 65534, dropped capabilities and no Docker socket in the job.
The job has one CPU, 256 MiB memory, 64 PIDs and a 35-second wait. An independent
supervisor enforces the 120-second lease. The trusted guest service signs the
result with a one-time key kept on separate media outside the container. The
result binds source SHA and byte digest, command, image config, platform,
runner, attempt, allocation and generation. Each stream has a 1 KiB bound and
a truncation flag.

Wrapper exit `0` means check success, `2` means a completed nonzero check,
and `1` means infrastructure failure. The authenticated result records the
actual check exit and bounded transcript. Both completed outcomes can receive
a receipt. A missing or invalid guest frame leaves no result. Keep the private
evidence and custody directories when diagnosing an interrupted run.

### Parent smoke on the reviewed candidate

Set `CANDIDATE_SHA` to the reviewed full candidate SHA already present in the
local repository. Run this in Bash from the supplied repository. The failing
fixture uses a private index and a disposable commit.

```bash
set -e -o pipefail
umask 077
BASELINE=73928abd3900d2cbd8ae1777246d16e926de4876
INSTALL="$(mktemp -d /private/tmp/apnr-installed.XXXXXX)"
SMOKE="$(mktemp -d /private/tmp/apnr-smoke.XXXXXX)"
git archive "$CANDIDATE_SHA" experiments/named-runner-local | tar -xf - -C "$INSTALL"
RECIPE="$INSTALL/experiments/named-runner-local"
RUNNER=macbook
NODE=/opt/homebrew/bin/node

git cat-file blob "$BASELINE:scripts/test-pr.sh" |
  sed 's/SKIP_DB_TESTS=0/SKIP_DB_TESTS=1/g' > "$SMOKE/failing-script"
BLOB="$(git hash-object -w --stdin --no-filters < "$SMOKE/failing-script")"
GIT_INDEX_FILE="$SMOKE/index" git read-tree "$BASELINE"
MODE="$(git ls-tree "$BASELINE" -- scripts/test-pr.sh | cut -d' ' -f1)"
GIT_INDEX_FILE="$SMOKE/index" git update-index --cacheinfo "$MODE,$BLOB,scripts/test-pr.sh"
TREE="$(GIT_INDEX_FILE="$SMOKE/index" git write-tree)"
FAIL_SHA="$(git -c user.name='Local smoke fixture' -c user.email=smoke@example.invalid \
  -c commit.gpgsign=false commit-tree "$TREE" -p "$BASELINE" -m 'Make the inventory check fail')"
test "$(git diff-tree --no-commit-id --name-only -r "$FAIL_SHA")" = scripts/test-pr.sh

PASS_STATUS=0
/usr/bin/python3 -I -S "$RECIPE/local-check.py" "$RUNNER" "$BASELINE" pr-test-report-v1 \
  > "$SMOKE/pass.log" 2>&1 || PASS_STATUS=$?
FAIL_STATUS=0
/usr/bin/python3 -I -S "$RECIPE/local-check.py" "$RUNNER" "$FAIL_SHA" pr-test-report-v1 \
  > "$SMOKE/fail.log" 2>&1 || FAIL_STATUS=$?
cat "$SMOKE/pass.log" "$SMOKE/fail.log"
test "$PASS_STATUS" -eq 0
test "$FAIL_STATUS" -eq 2

for EXPECTED_EXIT in 0 1; do
  LOG="$SMOKE/pass.log"
  if [ "$EXPECTED_EXIT" -eq 1 ]; then LOG="$SMOKE/fail.log"; fi
  EVIDENCE="$(sed -n 's/^Private evidence directory //p' "$LOG")"
  ALLOCATION="$("$NODE" -p 'require(process.argv[1]).binding.allocation' "$EVIDENCE/custody.json")"
  "$NODE" "$RECIPE/local-check.mjs" inspect "$EVIDENCE" "$ALLOCATION"
  "$NODE" -e '
    const r = require(process.argv[1]);
    require("node:assert/strict").equal(r.exit, Number(process.argv[2]));
    console.log(JSON.stringify({job:r.job,binding:r.binding,exit:r.exit}));
    for (const name of ["stdout", "stderr"]) {
      const stream = r[name];
      console.log(name, "truncated=" + stream.truncated,
        JSON.stringify(Buffer.from(stream.base64, "base64").toString("utf8")));
    }
  ' "$EVIDENCE/result.json" "$EXPECTED_EXIT"
  if "$NODE" "$RECIPE/local-check.mjs" delete "$EVIDENCE" "$ALLOCATION"; then exit 1; fi
  "$NODE" "$RECIPE/local-check.mjs" inspect "$EVIDENCE" "$ALLOCATION"
  "$NODE" "$RECIPE/local-check.mjs" release "$EVIDENCE" "$ALLOCATION"
  "$NODE" "$RECIPE/local-check.mjs" delete "$EVIDENCE" "$ALLOCATION"
done
```

The inspect calls open replacement controllers, verify replay of the sealed
bytes and receipt, and confirm Tart reports stopped with the disk present.
Delete checks exact disk absence and retained builder disk identity. The Linux
tests use a process fixture. Native Tart and live guest Docker qualification
requires the two smoke attempts on the owner's Mac.

## Desktop private synthetic staging

The supplied checkout for `lengthy-koala` was
`1c0d058e97ddc86768f86816f456072b06b22513`, matching the expected published main.
The parent should run these checks from the exact published candidate and record
its full SHA. Desktop staging uses the signed design-fixture preview app, a
same-user Unix socket, and the existing synthetic executor. Both modes use the
same pinned job and differ only in the executor's exit and bounded transcript.

### Linux process evidence

```bash
node --test tests/named-runner-local/staging-desktop-bridge.test.mjs
node --test --test-concurrency=1 \
  tests/named-runner-local/staging-admission.test.mjs \
  tests/named-runner-local/staging-recovery.test.mjs \
  tests/named-runner-local/desktop-fixtures.test.mjs
```

The bridge test forks the real staging controller and runner. It drops the
desktop submit reply after the controller commits, reconnects and retries the
same key, verifies controller receipt bytes and exit, then checks exact release
and runner journal deletion. It also checks fencing on changed or missing
placement, an ordinary task and controller loss.

### macOS model checks

Use Node 22 with built-in SQLite, the repository's supported Xcode, and its
existing preview signing setup. Run from the candidate checkout root:

```bash
git rev-parse HEAD
AUTOPOD_STAGING_TEST_NODE="$(command -v node)" swift test --package-path packages/desktop \
  --no-parallel --filter NamedRunnerStagingIntegrationTests
swift test --package-path packages/desktop --no-parallel --filter NamedRunnerFixtureTests
swift test --package-path packages/desktop --no-parallel \
  --filter 'namedAndUnknownTargetsFailBeforeLiveTransport|launchWithoutPlacementEvidenceFailsBeforeTransport|liveAdmissionDistinguishesOmissionFromExplicitInvalidValues|verifiedLegacyDefaultKeepsExecutionOverrideOmitted|namedInheritedPreviewCannotAuthorizeComposableCreation|profileMapperOnlyDefaultsOmittedExecutionTargets'
scripts/build-desktop-preview.sh --fixtures
```

The integration suite starts its own private harness for both modes and
reopens the adapter/store used by SwiftUI. These are model and transport checks.
Record actual app observations separately using the following steps.

### macOS app observation

1. In a terminal, start a fresh pass-mode harness from the candidate root.
   Save its JSON lines as controller evidence. Keep it running through both app
   launches and release.

   ```bash
   umask 077
   EVIDENCE="$(mktemp -d /tmp/ap-desktop-evidence.XXXXXX)"
   node experiments/named-runner-local/staging-desktop-harness.mjs --pass |
     tee "$EVIDENCE/pass.jsonl"
   ```

2. Copy the `path` value from the ready line into `STAGING_SOCKET` in a second
   terminal. Start the signed app's executable directly to pass the opt-in flag.

   ```bash
   APP="packages/desktop/build-preview/Build/Products/Debug/Autopod Preview.app"
   codesign --verify --deep --strict "$APP"
   "$APP/Contents/MacOS/Autopod Preview" --private-staging-socket="$STAGING_SOCKET"
   ```

3. In **Private staging → New staging check**, select the enrolled device.
   Choose **Preview staging check**. Record the device ID, generation and pinned
   job from Review. Choose **Submit staging check** explicitly, then record the
   request key and attempt from the pod detail. The named runner is the exact
   enrolled ID and generation shown in the preview.
4. Quit the app with Cmd-Q before authorizing release. Keep the harness
   running. Repeat the same app launch command. The app opens the latest
   controller attempt, also accessible under **Private staging → Open …**.
   Check the same attempt, request key, device and generation. Compare exit,
   stdout/stderr, receipt and result digest with the harness JSON. Confirm the
   storage remains retained. A failed check still delivers a receipt.
5. Choose **Release retained storage…**, review the exact attempt and receipt,
   then **Authorize deletion**. Wait for **Deleted · Controller confirmed**.
   Match the harness's second evidence line for that attempt with
   `status.disk === "deleted"` and the same result digest and receipt. The runner
   confirms removal of the synthetic retained allocation from its local journal.
6. Quit the app and stop the harness with Ctrl-C. Repeat from step 1 with
   `--fail` and `fail.jsonl` in a fresh evidence directory. Expect exit 0 and
   “Synthetic check passed” on stdout for the pass harness, and exit 1 and
   “Synthetic check failed” on stderr for the fail harness. The evidence lines
   carry the request key, attempt, exact binding, receipt, digest and raw result
   JSON with base64 transcript bytes.
7. For the controller-loss check, stop a harness with its app still open.
   Observe that the detail reports unavailable evidence and the composer
   blocks preview and submit. Quit and open the fixture app without the flag
   to check the existing sample-data flow.

Capture the candidate SHA, result IDs and controller lines alongside observed
screens for preview, reopened receipt and confirmed deletion in both modes.
The socket and controller are retired when the harness exits. App termination
leaves them running. The harness seeds a synthetic enrollment internally and
keeps runner authentication on its runner channel. Its desktop socket accepts
only the private fixture operations.
