# Named-runner registry

The daemon can enroll named runner devices and expose their inventory to Desktop-compatible
clients. The registry uses the active daemon SQLite database. Its capability policy is limited
to a single Linux arm64 guest slot under Tart isolation. A capability report describes the
guest environment and carries no claim about the physical host OS.

## Enablement and private ingress

The feature starts disabled. Leave `AUTOPOD_NAMED_RUNNERS` unset or set it to `0` for the
ordinary daemon. Enabling it requires all of the following:

- Set `AUTOPOD_NAMED_RUNNERS=1`. Configure the normal Entra tenant, API client ID and,
  where applicable, audience. The daemon refuses to enable this feature when configured to
  use local developer authentication.
- Set `AUTOPOD_NAMED_RUNNER_IMAGE_DIGEST` to the approved `sha256:` digest with 64 lowercase
  hexadecimal digits.
- Set `AUTOPOD_NAMED_RUNNER_PRIVATE_DIR` to a canonical absolute directory owned by the daemon
  UID with mode `0700`. Keep its parent path under trusted administrative control. Provision the
  following regular files in that directory, owned by that UID and readable only by it.

  | File | Contents |
  | --- | --- |
  | `client-ca.pem` | Exactly one dedicated private CA certificate for ingress clients; CA bundles are rejected |
  | `server-cert.pem` | Server PEM certificate and any intermediates, with a SAN for the private ingress hostname |
  | `server-key.pem` | Matching server PEM private key |

The complete socket path including `runner.sock` must fit in 103 bytes. The daemon creates
`runner.sock` inside that directory and serves HTTP/1.1 over TLS 1.3
on the socket. TLS terminates at the daemon and a client certificate chaining to the
configured CA is mandatory. With a remote runner, provision a separate **private network**
address and a layer-4 TLS pass-through forwarder to that socket. Restrict its network access
to authorized operator and runner networks and grant its process access to the protected socket
under the daemon's trust boundary. Keep this forwarding target out of the public daemon
listener, public reverse-proxy rules, and worker containers. Keep the stream unbuffered and
allow a two-minute connection. The runner initiates the outbound TLS connection and verifies
the private DNS hostname and server certificate with its configured trust roots.

Issue ingress client certificates to authorized operators and runners and protect their
private keys. Filesystem permissions, network reachability, and ingress certificates are
transport controls. Application authentication still requires a delegated Entra admin token
for administrative operations, a pairing challenge for enrollment, or the credential for
the specific device for a session. Use secret handling that excludes request authorization,
response bodies, and live credentials from logs, traces and artifacts. Invalid configurations
or a bind error prevent daemon startup when enabled. If a stale socket remains after a crash,
remove it only after confirming the owning daemon has stopped. Restart to load TLS file or
approved image changes. Operate a single daemon process per active registry database.

## Protocol

The ordinary daemon listens for `GET /named-runners` with its standard Entra bearer token.
Delegated users with the `viewer`, `operator`, or `admin` role receive the read-only
`NamedRunnerInventory` contract from `@autopod/shared`. Inventory is daemon-wide and shows
the device ID, enrollment generation, label, capabilities, times, connection status, and
capability eligibility. Treat labels as display text.

The following paths are on the private TLS listener. Send JSON bodies with
`Content-Type: application/json`. Authentication material goes in `Authorization`.

| Method and path | Authorization | Contract |
| --- | --- | --- |
| `POST /v1/challenges` | `Bearer <delegated admin token>` | Send `{"label":"Build Mac"}`. Receives `201` with `deviceId`, `challenge` and `expiresAt`. Keep the prospective device ID and expiry for reconciliation. Deliver the challenge to the intended runner through a protected channel. |
| `POST /v1/enroll` | `Pairing <challenge>` | Send a `NamedRunnerCapabilities` object. Receives `201` with the issued `deviceId`, a new `enrollmentGeneration` and `credential` exactly once per challenge. |
| `GET /v1/session` | `Runner <deviceId>.<credential>` | Receives an SSE `admitted` event, then heartbeat comments. Reconnect after expiry or transient disconnect with backoff. A duplicate active session receives `409`. |
| `PATCH /v1/devices/<deviceId>` | `Bearer <delegated admin token>` | Send a replacement label. Receives `204` for an existing identity. |
| `DELETE /v1/devices/<deviceId>` | `Bearer <delegated admin token>` | Receives `204` for an existing identity. Revocation persists and closes any active session for that device. |

The daemon generates each challenge and device credential with 256 random bits and stores
only purpose-specific SHA-256 digests. The runner should store its credential in protected
storage and present it only to this private TLS endpoint. The prospective device ID is not a
credential and does not appear in inventory until enrollment succeeds. Each issued challenge
gets a fresh device ID, and successful enrollment assigns a new generation even when a label
is reused. Pair again to change a device's reported capabilities and revoke the superseded
identity. Revoked records remain in inventory. Backups preserve the registry state as of the
snapshot. If restoring an older database, reconcile revocations before reopening private ingress.

If the enrollment reply is lost, the issuing admin should look up the exact saved `deviceId`
in inventory and revoke that ID if it exists. If it is not listed, wait until the issued
`expiresAt` has passed and read inventory again before replacing it: an earlier absence does
not rule out a late enrollment. Once the original ID is revoked or still absent after expiry,
issue a fresh challenge. Never choose by label or replay an enrollment to recover its
credential; a consumed challenge cannot replay credential delivery.

The daemon accepts pairing challenges for five minutes and caps pending challenges at 64 and
historical enrollments at 1,024. The private listener limits JSON bodies to 2 KiB, TLS handshakes
to five seconds, and HTTP request receipt to ten seconds. It allows up to 64 transport
connections, 32 active sessions, and 256 requests per minute across the listener. Sessions
expire after two minutes and last seen records the most recent authenticated session admission.
Clients should treat `401` as a credential failure and back off on `429`.

`executionEligible` requires a live authenticated session, the configured image digest,
and positive image verification and guest boot reports. These reports come from the enrolled
device. This flag only expresses current capability policy. Desktop selection, hosted launch
admission, hardware attestation, guest execution, and workspace transfer require subsequent
integration.
