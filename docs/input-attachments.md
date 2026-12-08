# Reference attachments at pod launch

Attach wireframes, screenshots, or HTML and its local assets **without adding them to the target repository**:

```sh
ap run --repo my-app --task 'Implement the attached dashboard wireframe' \
  --attach /private/design/dashboard.html \
  --attach /private/design/dashboard.png

ap run --repo my-app --task 'Use this prototype as the reference' \
  --attach-dir /private/design/dashboard-prototype
```

Both flags are repeatable and work with ordinary task text, `--file`, or `--spec`.
`--attach-dir` preserves the selected folder name and relative asset paths. It
skips hidden entries and dependency/build directories (`node_modules`, `vendor`,
`dist`, `build`, `coverage`). Symlinks, special files, unsafe/colliding paths,
unsupported extensions, and trees exceeding 2,000 entries are rejected.

The macOS **New pod** composer has a Reference attachments section with a file or
folder picker, file-URL drop, image paste, and removable rows. Selection freezes
local bytes; preview uploads and seals them. Launch review displays the exact
manifest and bundle digest. The feature is disabled for daemons that do not
advertise `inputBundles.available`.

## What the worker receives

- `/autopod/inputs/manifest.json`: admitted bundle identity and per-file hashes.
- `/autopod/inputs/files/<relative-path>`: exact reference bytes.
- Generated instructions listing the references and the reference-only boundary.

Provisioning never writes references under `/workspace`, commits them, adds them
to a software image, or publishes them to a PR/screenshot ref/notification. Docker
uses a read-only bind mount. Azure sandbox snapshots are explicitly protected as
root-owned read-only inputs before the worker starts; they are not live host
mounts. A trusted pre-agent command verifies the container's manifest and every
file hash, rejects redirected paths/unexpected entries, and tears down the
container on delivery mismatch. It reads bytes only; uploaded scripts are never
executed by this check. An agent with source-write authority can still deliberately copy a file,
so instructions prohibit doing so unless the task explicitly requests a shipped
asset.

This is separate from `specFiles` / `--include-specs`, which intentionally commit
spec source. Existing `specContextFiles` remain UTF-8 text only; do not put binary
images through the older `--spec` file collector.

## Limits and interpretation

- 50 files; 10 MiB per file; 25 MiB per bundle.
- Portable relative paths, at most 240 characters / 16 segments, at most 240 UTF-8
  bytes per segment, no hidden paths.
- Text/Markdown/HTML/CSS/JavaScript/JSON/YAML/CSV, SVG source, Draw.io XML, PNG,
  JPEG, WebP, GIF, and PDF references.
- Raster headers must declare positive dimensions, at most 16,384 pixels per
  side and 40 megapixels. This is a resource bound, not full image validation.
- Four concurrent binary uploads per daemon. No global HTTP body-limit increase.

**File delivery is not proof of visual interpretation.** The worker is instructed
to use its native image-reading tool and report a blocker if it cannot inspect a
required visual reference. No image payload is silently substituted with base64
text. Actual visual support depends on the selected runtime/model; it is not
qualified merely by uploading a file. PDF/SVG/Draw.io are reference files, not
promises of native rendering.

Uploading/sealing HTML does **not execute it**. Rendering is optional and requires
a separately configured isolated renderer (below). HTML is never served in the
authenticated daemon/application origin. Original downloads remain inert
attachment-disposition octet streams with `nosniff` and a sandbox CSP. Supply a
companion screenshot when rendering or native image interpretation is unavailable.

Independent visual comparison is **not automatic**. Configured isolated Claude
and Codex reviewers receive original PNG/JPEG/WebP references as native image
inputs, plus bounded source text for text references (64 KiB/file, 128 KiB total,
explicitly marked when truncated). They never read the coding worker's reference
copies or get its workspace/tools/credentials. Raster GIF/PDF interpretation is
not implied.

When advisory browser QA is enabled and application views were captured, those
screenshots are delivered as separate **observation** images alongside the original
**reference** images. Without observation images, the reviewer is explicitly told
not to claim a rendered-UI comparison. Advisory findings remain advisory; this
feature does not disable or replace blocking code/contract checks.

Native review input is bounded to 8 images / 8 MiB total (references plus
observations); an oversized input fails explicitly, never silently drops images.
Claude uses verified streaming-JSON image blocks, Codex native `--image` files.
Reviewer-run receipts retain prompt and image hashes, roles and sizes—not image
bytes or filenames. A receipt proves submitted content, not model correctness.
Historical reviews are not retroactively classified. Capabilities advertise
`inputBundles.visualReview` as `{ available: true, automatic: false,
requiresAdvisoryBrowserQa: true }`.

## Isolated HTML reference rendering

Operators may build `templates/reference-renderer/Dockerfile` and configure its
**trusted, locally present content digest** as `referenceRendererImage` in
`AUTOPOD_CONFIGURATION_HOST_FILE`. Add the field to the existing operator
settings; do not replace other security/limit settings. Existing Docker ceilings
must allow one CPU and 1 GiB; enabling the renderer never raises them. Example:

```json
{ "referenceRendererImage": "registry.example/renderer@sha256:<64 lowercase hex digits>" }
```

The renderer is not a repository/environment image. Runtime requests never pull
images or receive registry credentials. Without a configured Docker-backed
renderer, HTML remains available as source and no privileged browser fallback is
attempted. In `GET /configuration/capabilities`, `inputBundles.htmlRendering.presets`
maps locally available preset names to their dimensions. The legacy `available`
and `viewport` fields still describe desktop. A locally present legacy image
supplies desktop. For narrow, configure a trusted digest built from the updated
renderer template, whose image label `io.autopod.reference-renderer.narrow-protocol`
is `2`. A missing image advertises no presets.

- Coding workers get `render_reference({ path: "folder/design.html" })` when
  configured. Omission and `preset: "desktop"` select the canonical desktop
  view. Pass `preset: "narrow"` for the 390×844 view. An unsupported name or
  unavailable narrow renderer fails explicitly. The tool selects only that
  pod's admitted originals and returns a native
  JPEG image, not base64 text. Native tool images are limited to 512 KiB; larger
  results fail explicitly and remain available through the owner API.
- Isolated reviewers prepare the desktop view for up to four HTML files per
  bundle when the renderer is configured. The review cap remains eight images
  and 8 MiB total. Images consumed as local HTML assets are identified
  in provenance, not redundantly attached as separate full-image inspections.
  Pixels outside the captured viewport are explicitly **not** attested.
- Each job runs as UID 1000 in a separate disposable container: network `none`,
  read-only root filesystem, no capabilities, no host/worker mounts, no daemon/MCP
  or model credentials, no ports, disabled Docker logging. Originals arrive only
  through bounded stdin and are resolved from memory, never a host filesystem.
- Only exact admitted bundle resources are fulfilled on `https://reference.invalid`.
  External/metadata/loopback/file requests, WebSockets, service workers, frames,
  popups and main-frame escapes are denied. HTML scripts may run **inside this
  boundary**; application ports, runtime egress and validation policy are unchanged.
- The fixed presets are **desktop (1280×900)** and **narrow (390×844)**. Both use
  desktop browser defaults at scale 1, light scheme, en-US/UTC, reduced motion and
  JPEG quality 80. Capture waits for page load, fonts and decoding of supplied
  local images. Each result is a static viewport screenshot. Missing remote
  assets/fonts may materially change it.
  Blocked resources and script errors are recorded as coverage limitations, never
  fidelity proof. User console/error contents are not written to renderer logs.
- Two jobs maximum, 1 GiB memory without swap, one CPU, 256 processes, 256 MiB
  scratch, an out-of-process 25-second container watchdog and 30-second controller
  deadline. A cancelled review does not schedule more reference renders.
  Unconfirmed cleanup blocks further allocations rather than pretending success.

Receipts bind raster bytes to source, bundle and resource hashes, the renderer
digest and protocol, browser version, preset dimensions, quality and capture
time. Protocol 1 identifies desktop through its fixed dimensions. Protocol 2
records the `narrow` preset explicitly. Migration 301 retains existing desktop
receipts and pixels verbatim. Each bundle, HTML path and preset has its own
canonical first successful capture, which survives retries, restarts and
renderer-image upgrades. Upload a new bundle to intentionally obtain a fresh
reference snapshot. Storage allows four HTML previews per bundle per preset and
100 MiB of derivative bytes per owner. Derivatives share the global 2 GiB quota,
backup and pin/GC boundary with originals. Missing or corrupt source or
derivative bytes fail closed.

The desktop composer still does not execute HTML locally or embed active HTML.
Renderer availability does not establish deployed-worker model comprehension or
an actual rendered-application comparison.

## Identity, recovery, privacy, and retention

Original bytes and manifests are stored in SQLite (migration 238) rather than
large base64 strings in launch JSON. The existing verified SQLite backup therefore
includes originals; filesystem worker copies can be re-created after restore.
Ensure normal DB/WAL/backup disk headroom. Storage is bounded to 250 MiB and 100
bundles per owner and 2 GiB total. Reserved upload sizes count against quota.

Bundle upload keys are owner-scoped and stable for exact retries. Sealing checks
all file bytes against the manifest. Sealed bytes cannot be replaced through the
API. A launch carries only `work.inputBundle: { id, digest, files }`, and the frozen
launch digest binds that exact manifest. Admission checks ownership and pins the
bundle in the same transaction as the pod record.

The CLI saves the exact sealed launch request before submission. After a lost
reply, use its printed `ap run --config <receipt>` command. Do not rerun attachment
flags against changed local files as an exact launch retry. Combining attachment
flags with `--config` requires `--override-config` and creates new preview/launch
identity unless an explicit request key is supplied (conflicting reuse is rejected).

References survive retry/re-provisioning, follow-up/fix/spawn-worker derivations,
and retained pod history. `work.inputBundle: null` explicitly clears inherited
references for a new launch. Series requests may select `inputBundle` at the series
request's top level; current normal pod CLI/desktop attachment pickers do not add
series-picker or phone-uploader support.

Authenticated human/operator accounts on this single-user daemon can read sealed
bundle manifests, original downloads and attachment-bearing source configuration,
regardless of uploader account. Only the uploader can inspect incomplete upload
metadata. Mutations, renderer POST requests and launch/fork/reuse admission remain
owner-bound; shared viewing grants no admission authority. Pod tokens do not
authorize these endpoints. Ordinary pod list/detail DTOs withhold attachment
manifests. Local absolute paths and original bytes are not inserted into upload/launch
receipts. Normalized native-image activity summaries withhold image blocks and
known reference-file read contents. Treat provider-owned sessions/raw debugging
transcripts as sensitive task data; model descriptions and arbitrary unstructured
CLI output are not a data-loss-prevention boundary.

An hourly sweeper removes unpinned incomplete uploads after one day and unpinned
sealed uploads after seven days. Admission pins intentionally survive parent pod
and container deletion: retained task history or descendants may still need the
references. There is no automatic expiration of pinned originals or destructive
quota-bypass cleanup; storage exhaustion requires an explicit retention decision.
Existing duplicate-work preflight remains conservative (task/contract identity);
changing a wireframe alone does not silently bypass duplicate-work safeguards.
Explicit human `work.intentionalRerun` also supports repository-less composed
workspaces. The prior immutable launch must verify within a 1 MiB evidence bound and explicitly record
`repository: null`; the new workspace must be explicitly empty too. The rerun
journal records a non-Git `empty-workspace` scope, distinct task/execution and
human reason/request key, without inventing a Git preflight or inheriting old
approval. Missing/corrupt historical identity and Git/empty scope changes remain
blocked. Reuse the exact saved launch request after uncertain submission rather
than changing keys or clearing the rerun declaration.

For a screenshot-only artifact smoke test, save the report as `research-output.md`
in the writable workspace root (normally `/workspace`), not an assumed writable
`/artifacts` root directory. This tests native reference interpretation and
artifact capture only, not application rendering or visual fidelity.

## Upload API

Human/operator bearer authentication is required throughout:

1. `POST /input-bundles` with `{ requestKey: <UUID>, files: [...] }`; each file has
   `path`, `mediaType`, `byteLength`, and lowercase SHA-256. Returns sorted manifest,
   bundle `id`, manifest `digest`, and `status`. Same owner/key/content replays;
   different content conflicts.
2. `PUT /input-bundles/:id/files/:index`, with `Content-Type:
   application/octet-stream` and exact bytes (indices follow the returned manifest).
   Operator authentication and ownership are checked before reserving a body-buffer
   slot. Buffering is capped per file, four concurrent uploads are allowed, and an
   absolute 30-second body deadline releases stalled requests.
3. `POST /input-bundles/:id/seal`; missing or mismatched bytes fail closed.
4. Include the sealed reference (without `status`) in `LaunchRequest.work.inputBundle`.
5. `GET /input-bundles/:id` returns sealed metadata to any authenticated operator
   (incomplete metadata only to its owner); `GET /input-bundles/:id/files/:index`
   downloads verified sealed raw bytes to any authenticated operator.
6. Optional `POST /input-bundles/:id/render` with `{ "path": "folder/design.html" }`
   returns `{ receipt, base64 }` for a source-bound JPEG, at most 2 MiB decoded.
   Add `"preset": "desktop"` or `"preset": "narrow"` to select a view. Invalid
   selectors return HTTP 400. Unavailable narrow rendering returns HTTP 503.
   Owner authentication and `private, no-store` apply. The only request fields
   are the bundle-relative HTML path and optional named preset. The endpoint can
   serve a canonical raster without re-executing HTML.

A replay of an already-sealed file upload succeeds only for the same bytes. An
admitted manifest mismatch, unavailable/corrupt input, unsafe cached copy, or
unsupported storage capability fails explicitly rather than dropping references.
Do not downgrade a daemon with admitted attachment-bearing pods to a binary that
does not understand this contract; older workers cannot preserve these inputs.
