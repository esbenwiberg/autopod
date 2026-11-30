# Runner workspace coding output

The runner can return replacements for explicitly writable files from the
[frozen source bundle](runner-workspace-input.md). The return binds each edit
to the source bundle and its original contents, and carries the exact new
bytes. Replacement with an empty file is supported.

## Linux guest capture

Copy `packages/daemon/src/runner-workspace/guest-output.ts` into the pinned
guest's launcher-owned code location. It runs with Node 22.18+ and built-ins
on Linux arm64 or x64. A launcher module can import it directly using Node's
TypeScript stripping. The launcher supplies an already opened descriptor for
the isolated source directory, the original manifest and bundle ID, and the
explicit nonempty writable subset. The module needs only those inputs.

~~~ts
import { captureGuestOutput } from './guest-output.ts'

const frame = captureGuestOutput({
  rootFd,
  manifest,
  bundleId,
  writablePaths,
})
~~~

The launcher must establish the root descriptor before handing over the
workspace and keep it open through capture. Run capture after job descendants
are stopped, in a guest with a trusted procfs at `/proc`, an ordinary local
filesystem for source, and no job-controlled mounts or host filesystem
exposure. Capture walks one component at a time through pinned directory
descriptors. It inspects a pinned leaf before opening it for content, rejects
links and special or executable files, reads at most its admitted size and
one extra byte, and checks file and directory bindings again before returning
bytes. The binding checks detect substitution during capture and complement
the requirement to stop concurrent writers. They do not provide an atomic
filesystem snapshot.

Capture reads only the approved paths. A missing approved file fails capture.
Changes outside the subset are ignored, including extra files. The format
expresses final replacements at existing paths and carries no operation
history, file modes, metadata, or instructions.

## Version 1 binary frame

The fixed header is the seven ASCII bytes `APOUT1\0` (including NUL),
the 32 raw bytes of the SHA-256 source bundle ID, and a one-byte edit count.
Each following entry is laid out as follows.

| Field | Bytes |
| --- | ---: |
| Zero-based index in the original manifest | 1 |
| Original SHA-256 digest, raw | 32 |
| Replacement SHA-256 digest, raw | 32 |
| Replacement length, unsigned big-endian | 4 |
| Exact replacement contents | Declared length |

Indexes must strictly increase. Each replacement must differ from its
original. A zero-count frame represents an unchanged writable subset. The
frame ends after the last entry. Maximums are 32 edits, 128 KiB per replacement,
512 KiB combined replacement bytes, and 526,504 bytes for a whole frame.
The source bundle's manifest and path bounds still apply. Replacements must be
valid UTF-8 with the same control-character restrictions as the source, and
the original bytes of the replacement are preserved, including BOM and CRLF.

## Daemon verification and candidate

Retain the original bundle buffers and writable subset in daemon-owned
allocation state. Obtain both from that state at return time. The frame
contains neither the policy nor a source location. Use `readCheckedOutput`
with a raw bounded byte stream, or `verifyGuestOutput` with an already
bounded buffer. The transport owner must enforce a deadline, cancellation,
and bounded chunk delivery before buffering the body. The stream verifier
rejects excess bytes before copying them and requires EOF.

Verification binds the frame to the retained bundle ID, recomputes the
bundle hash and original file digests from the retained bytes, and checks
the indexes, policy, digests, lengths, and text before returning a candidate.
The result contains the bundle ID and a list of replacements with the exact
manifest path, digests, and independent copies of old and new bytes. This is
a reviewable file delta. On the exact selected source, replace each listed
file's old bytes with its new bytes and preserve all other files and modes.
Any future application must verify all old bytes against a separately
prepared candidate before applying the delta. These APIs perform no daemon-side
filesystem operations.

Future allocation owns source provisioning and the writable subset. Receipt
issuance and promotion must independently bind the checked candidate to the
intended launch, review it, and perform their own authorization and validation.
Output bytes are an untrusted proposal and the digests provide integrity
checks. A successful verification does not establish who made the edits or
grant execution, publication, or release authority.
