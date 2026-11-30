# Runner workspace source input

`buildRunnerSourceBundle` in `packages/daemon/src/runner-workspace/source-bundle.ts`
is a daemon-internal adapter for freezing reviewed source at immutable allocation
for the narrow Linux/arm64 coding profile. The caller supplies three trusted inputs:

1. A daemon-owned handle to a complete, local SHA-1 Git object directory,
   such as the `objects` directory of a bare repository. Keep the store available
   for the call and under exclusive trusted administrative control. Use a
   standalone object store with ordinary loose or packed objects and no alternates,
   filesystem indirection into other stores, or partial-clone dependencies.
2. The already resolved lowercase 40-hex commit ID. Pin the intended commit
   before allocating and treat any adapter failure as an allocation failure.
3. An explicit, nonempty daemon policy list of reviewed file paths for that
   commit. Source must come from a curated disposable repository with intentionally
   reviewed content. Filenames, UTF-8 validation, and scanners cannot prove
   absence of secrets. Supply only source that is approved for the guest.

The adapter follows the commit's raw tree by exact, case-sensitive component
name and verifies the object IDs of the commit, traversed trees, and selected
blobs. Git sees an isolated metadata directory and the enrolled object store.
It reads raw objects with ambient and source repository configuration, refs,
replacement objects, lazy fetching and transport disabled. No checkout, filters,
hooks, archive handling, or staging of source files is involved. There are no
implicit context files or directory expansion.

## Supported paths and bounds

Paths are relative ASCII, with slash-separated components beginning with an
ASCII letter, digit, or underscore. Subsequent characters may also include
periods and hyphens, and a component may not end with a period. Hidden paths,
drive/device aliases, common dependency directories and lockfiles, VCS
metadata, duplicate selections, case-folded file conflicts, and file/parent
conflicts are rejected. A visited tree with duplicate or ASCII case-colliding
entries is rejected. The allowed lowercase extensions are `.js`, `.mjs`,
`.cjs`, `.ts`, `.mts`, `.cts`, `.jsx`, `.tsx`, `.py`, `.go`, `.rs`, `.c`,
`.h`, `.cpp`, `.hpp`, `.java`, `.rb`, `.md`, and `.txt`.

Intermediate entries must have raw tree mode `40000` and selected files must
have regular non-executable mode `100644`. Files must be valid UTF-8 without
C0/C1 controls or DEL, except tab, LF, and CR. Empty files are supported.
Accepted bytes are unchanged, including newline encoding and any UTF-8 BOM.

| Limit | Maximum |
| --- | ---: |
| Selected files | 32 |
| Path length and depth | 192 bytes and 8 components |
| File payload | 128 KiB |
| Aggregate payload | 512 KiB |
| Manifest | 4096 bytes |
| Commit object | 16 KiB |
| Individual traversed tree object | 128 KiB |
| Distinct traversed tree objects, cumulative | 512 KiB |
| Git read deadline, shared across the call's read processes | 15 seconds |

Object types and advertised sizes are checked before requesting raw contents.
Child output is bounded and returned object bytes are checked against the
advertised size and ID. Payload and manifest budgets are checked before
requesting blob contents. A missing, unsupported, or oversized input rejects
the entire bundle.

## Bundle format

The adapter returns three fields. Treat both returned buffers as immutable once
the identity has been recorded.

- `manifest` is UTF-8 JSON with no added whitespace or newline. Its keys, in
  order, are `version` (number `1`), `sourceCommit`, and `files`. Each file
  has `path`, `size` (bytes), and `sha256` (lowercase hex), in that order.
  Files are sorted by ASCII path.
- `bytes` is the concatenation of the original file bytes in manifest order.
  The manifest sizes delimit the individual slices.
- `bundleId` is lowercase hexadecimal SHA-256 over the ASCII bytes of
  `autopod-runner-source-v1`, one NUL byte, the manifest bytes, and then the
  concatenated payload bytes. The identity binds the format, commit, file
  names, sizes, digests, and contents.

Future allocation code can retain the commit and bundle identity and pass the
two buffers to a separately admitted consumer. This adapter only produces the
input and does not change the fixed-check protocol.
