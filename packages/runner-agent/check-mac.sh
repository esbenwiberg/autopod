#!/bin/sh
set -eu

if [ "$(uname -s)" != Darwin ]; then
    echo "DEFERRED_NATIVE_CHECKS: macOS is required" >&2
    exit 2
fi
if [ "$#" -ne 2 ]; then
    echo "usage: sh packages/runner-agent/check-mac.sh FULL_SOURCE_SHA OUTPUT_DIRECTORY" >&2
    exit 2
fi

source_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
if [ "$(git -C "$source_dir" rev-parse HEAD)" != "$1" ] ||
    [ -n "$(git -C "$source_dir" status --porcelain --untracked-files=all)" ]; then
    echo "REFUSED: expected an exact clean source checkout" >&2
    exit 1
fi

sh "$source_dir/build.sh" "$2"
product="$2/autopod-runner-watchdog"
host_arch=$(uname -m)
product_arch=$(lipo -archs "$product")
printf 'source=%s\nproduct=%s\nhost_arch=%s\nproduct_arch=%s\n' \
    "$1" "$product" "$host_arch" "$product_arch"
file "$product"
[ "$product_arch" = "$host_arch" ]
shasum -a 256 "$product" "$2/librunner-lease.a"
"$product" --check-clock
echo "REFUSED_TO_QUALIFY: Tart fail-stop topology has no qualified lifecycle driver"
