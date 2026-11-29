# Producing and approving a private qualification fixture

Three distinct roles: the **producer** builds in an isolated disposable environment;
an **approver** independently authenticates the producer and reviews the inputs;
the **consumer** runs a specific reviewed candidate. A digest calculated by the
consumer, or a key shipped with the disk, is not provenance. No published image,
account trust modification, secret in the VM, or new key generated for a test.

1. On the producer's Mac, start with Tart 2.42.0 and the exact Linux/ARM64 base
   qualified in `specs/distributed-runners/result-handoff.md`. Confirm its digest
   with the approver. No tags, insecure downloads or existing local VMs. Use
   the trusted Tart executable in a fresh 0700 home, with no credentials:

   ```sh
   P=$(mktemp -d /private/tmp/apnr-producer.XXXXXX) || exit 1
   mkdir -m 700 "$P/tart" || exit 1
   T=/opt/homebrew/bin/tart
   pt() { env -i HOME="$P" TART_HOME="$P/tart" TART_NO_AUTO_PRUNE=1 PATH=/usr/bin:/bin LC_ALL=C "$T" "$@"; }
   BASE=ghcr.io/cirruslabs/debian@sha256:78ed2f9e2f330015e7d5c0aa46dc33b4cbf39e4b14bf50f4a97917ccd24a07f1
   pt clone "$BASE" producer
   pt get producer --format json
   ```

2. With the clone **stopped**, use a trusted offline guest-disk editor on the
   producer side. For example, given a verified raw clone disk (not the OCI
   cache or a live/mounted filesystem), use libguestfs on its private copy:

   ```sh
   F=experiments/named-runner-local/fixture
   virt-customize --no-network --format raw -a "$CLONE_DISK" \
     --mkdir /usr/local/lib/autopod-fixture \
     --upload "$F/emit.sh:/usr/local/lib/autopod-fixture/emit.sh" \
     --upload "$F/autopod-fixture.service:/etc/systemd/system/autopod-fixture.service" \
     --run-command 'systemctl enable autopod-fixture.service && systemctl mask systemd-networkd-wait-online.service serial-getty@hvc0.service'
   ```

   Do not guess the disk format. Verify required tools (`ip`, `systemctl`),
   no personal accounts/keys, login or guest-agent services, host mounts,
   registry credentials or network dependencies. Reject unsuitable inputs;
   record any additional preparation for independent review. Return the edited
   disk only to the exact stopped private clone. `emit.sh` checks Linux/aarch64,
   no default routes, no host filesystem mounts of type virtiofs/9p and no
   default Docker socket, emits the fixed marker, then requests shutdown.
   These guest assertions supplement, not replace, host isolation.

3. Export only that stopped guest. Record the base digest, tools/versions,
   recipe revision, checks and final export digest. The producer reviews the
   exact bytes before signing with its **existing independent Ed25519 key**;
   one example with OpenSSL 3+, from a private output directory:

   ```sh
   pt export producer "$PWD/fixture.tvm" &&
   SHA=$(shasum -a 256 fixture.tvm | cut -d' ' -f1) &&
   printf '{"fixture":"hello-linux-v1","os":"linux","arch":"arm64","format":"tart-offline-v1","sha256":"%s"}\n' "$SHA" > manifest.json &&
   openssl pkeyutl -sign -rawin -inkey "$PRODUCER_KEY" -in manifest.json -out manifest.sig
   ```

   No private key enters the guest or consumer. An export is not assumed to be
   byte-reproducible; each new export requires independent provenance. Transfer
   only `fixture.tvm`, manifest and detached signature to the consumer.

4. For the `qualify` command, the approver must authenticate the producer's
   Ed25519 SPKI public key through a separate trusted channel and pin its PEM in
   `experiments/named-runner-local/qualification-authority.pem` **in the reviewed
   candidate commit**. The repository intentionally ships no default key. An
   untracked file, an unstaged replacement and `HOME` overrides do not select
   the authority. Never commit a key taken on trust from the fixture bundle.
   This review is specific to the private candidate; it does not enroll a
   runner or provision account trust. Verify the clean checkout and exact
   reviewed SHA, then follow the [native replay](../README.md#apple-silicon-tart-smoke).

5. Record the seal, receipt on replay, stopped phase and retained allocation
   directory. Reconnect with the exact binding; separately grant release, run
   the exact delete and check `deleted` and disk absence. Never prune Tart or
   infer release from an absent process. Report a hold, not a pass, if any
   signature, guest output, stop or custody observation is missing.
