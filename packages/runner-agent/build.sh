#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
    echo "usage: sh packages/runner-agent/build.sh OUTPUT_DIRECTORY" >&2
    exit 2
fi

source_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
mkdir -p -- "$1"
cd -- "$1"

"${CC:-cc}" -std=c11 -D_GNU_SOURCE -D_DARWIN_C_SOURCE -O2 -Wall -Wextra -Werror \
    -c "$source_dir/clock.c" "$source_dir/lease.c"
"${AR:-ar}" rcs librunner-lease.a clock.o lease.o
"${CC:-cc}" -std=c11 -O2 -Wall -Wextra -Werror "$source_dir/watchdog.c" \
    clock.o lease.o -o autopod-runner-watchdog
