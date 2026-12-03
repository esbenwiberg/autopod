# .NET 10, Chromium and PostgreSQL 17 pilot

The admitted Autopod source SHA for this pilot was
`4b922b9caff9bc11d5c2b4b666c7c20a431cb521`, matching the researched main
baseline. Signal PR #16 merged at `cda5294367f8485be49260106676e10507f26995`.
Its native verification stopped at missing `initdb` on the stock image,
before any real PostgreSQL or browser assertions.

From the Autopod repository root, on an operator host with Docker and read
access to the base image registry, run these commands:

```bash
base='ewiautopodacr.azurecr.io/autopod-dotnet10@sha256:a30b729611432f477db98a6955b92c417728973a019c4484fd0c28c3d8dd36cc'
docker build --build-arg "DOTNET_BASE=$base" \
  -f templates/pilot/Dockerfile.dotnet10-pg17 -t autopod-dotnet10-pg17-pilot:local .
docker run --rm -i --network none --no-healthcheck --entrypoint /usr/bin/timeout \
  autopod-dotnet10-pg17-pilot:local --kill-after=10s 120s \
  /bin/bash -s < templates/pilot/smoke-dotnet10-pg17.sh
```

The local tag is only for this smoke. To qualify a rebuilt Autopod .NET 10
base, set `base` to its reviewed `repository@sha256:…` reference and rerun
both commands. The base must already provide the Autopod worker account,
.NET 10, Node and cached Playwright Chromium. The overlay selects PGDG using
the base's Debian or Ubuntu release codename and follows PGDG's current PG17
package updates. Record the base digest, OS codename, installed PG17 version,
and candidate image identity with the result.

The smoke runs as the image's worker user with the standard
`/usr/local/bin:/usr/bin:/bin` search path. It verifies `initdb`, `pg_ctl`,
`postgres` and `psql` resolve to the PostgreSQL 17 executables via
`/usr/local/bin`, even when a sandbox login shell resets an image's `PATH`.
It renders a page with the inherited Chromium and initializes a private temporary
PostgreSQL 17 cluster. It checks TCP
on loopback, disabled Unix sockets, a working `pgcrypto` digest, and explicit
shutdown. The isolated network keeps the smoke's loopback trust authentication
local to that container.

## Hosted acceptance

After local qualification, an authorized operator should boot the immutable
candidate in a new disposable Azure Sandbox without Docker access. Use Signal
at `cda5294367f8485be49260106676e10507f26995` and run the merged harness from
the Signal checkout:

```bash
bash scripts/verify-sentry-settings-case.sh --native
```

Capture the candidate digest, Signal SHA, and harness result showing real PG17
migrations and privilege assertions, hosted Chromium, the app restart, and
same-case replay with no duplicate. The first pilot passed this suite only
with an explicit PostgreSQL `PATH` prefix. To qualify a corrected image as
drop-in, use the unmodified command above with the worker's normal inherited
`PATH`; a pass with the prefix does not qualify the default invocation.
