#!/usr/bin/env bash
set -euo pipefail

# Exercise the standard worker search path, not an image-specific PATH extension.
export PATH=/usr/local/bin:/usr/bin:/bin

test "$(id -un)" = autopod
test "$(id -u)" -ne 0
# shellcheck source=/dev/null
. /etc/os-release
printf 'Base distro: %s (%s)\n' "$ID" "$VERSION_CODENAME"
dotnet --list-sdks | grep -E '^10\.'
node --version
node <<'JS'
const assert = require('node:assert/strict');
const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({ timeout: 15_000 });
  try {
    const page = await browser.newPage();
    await page.goto('data:text/html,<title>Autopod pilot</title>', { timeout: 10_000 });
    assert.equal(await page.title(), 'Autopod pilot');
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
JS

for binary in initdb pg_ctl postgres psql; do
  launcher=$(command -v "$binary")
  test "$launcher" = "/usr/local/bin/$binary"
  test "$(readlink -f "$launcher")" = "/usr/lib/postgresql/17/bin/$binary"
  "$binary" --version | grep -E 'PostgreSQL\) 17\.'
done
clusters=$(pg_lsclusters --no-header)
test -z "$clusters"

scratch=$(mktemp -d)
data="$scratch/data"
log="$scratch/postgres.log"
cleanup() {
  local result=$?
  if (( result != 0 )) && [[ -f "$log" ]]; then
    cat "$log" >&2
  fi
  if [[ -f "$data/postmaster.pid" ]]; then
    pg_ctl -D "$data" -m immediate -w -t 5 stop || return 1
  fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT

# The documented container invocation gives this port a private network namespace.
initdb -D "$data" -U autopod --auth-host=trust --auth-local=reject --no-instructions
cat >> "$data/postgresql.conf" <<'CONF'
listen_addresses = '127.0.0.1'
port = 55432
unix_socket_directories = ''
CONF
pg_ctl -D "$data" -l "$log" -w -t 15 start
psql=(psql -X -w -h 127.0.0.1 -p 55432 -U autopod -d postgres -v ON_ERROR_STOP=1)
export PGCONNECT_TIMEOUT=5
"${psql[@]}" -c 'CREATE EXTENSION pgcrypto'
test "$("${psql[@]}" -At -c "
  SELECT current_setting('server_version_num')::int / 10000 = 17
    AND inet_server_addr() = '127.0.0.1'::inet
    AND current_setting('listen_addresses') = '127.0.0.1'
    AND current_setting('unix_socket_directories') = ''
    AND encode(digest('abc', 'sha256'), 'hex') =
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
")" = t
pg_ctl -D "$data" -m fast -w -t 15 stop
status=0
pg_ctl -D "$data" status || status=$?
test "$status" -eq 3
echo 'Passed non-root .NET 10, Node, Chromium and PostgreSQL 17 runtime smoke'
