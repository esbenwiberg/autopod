#!/bin/sh
# Runs only inside the independently prepared Linux guest.
set -eu
test "$(uname -sm)" = 'Linux aarch64'
test -c /dev/hvc0
test ! -S /var/run/docker.sock
if grep -Eq ' - (virtiofs|9p) ' /proc/self/mountinfo; then exit 1; fi
# The private datagram NIC may exist, but it must not have an off-link route.
for family in -4 -6; do
  routes=$(ip "$family" route show table all)
  case "$routes" in default*|*'
default '*) exit 1;; esac
done
sleep 10
printf '%s\n' 'Autopod offline Linux fixture v1' > /dev/hvc0
sleep 2
systemctl --no-block poweroff
