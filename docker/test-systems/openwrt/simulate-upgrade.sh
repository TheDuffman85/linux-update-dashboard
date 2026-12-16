#!/bin/sh
# Simulates a package upgrade for the OpenWrt fixture: renames a copy over files
# that running processes have mapped, so /proc/<pid>/maps lists the old ones as
# "(deleted)" and the dashboard's scan flags those processes.
#
#   ludash-simulate-upgrade         demo service, uhttpd, network, and a process outside a service
#   ludash-simulate-upgrade --libc  also musl, which flags procd (PID 1) and every service
#
# Run it again after restarting services to flag them again:
#   docker exec ludash-test-openwrt ludash-simulate-upgrade
set -eu

replace() {
  cp -p "$1" "$1.ludash-new"
  mv -f "$1.ludash-new" "$1"
  echo "Replaced $1"
}

# Started outside procd, so the dashboard lists it but cannot restart it.
orphan=$(cat /tmp/ludash-orphan.pid 2>/dev/null || true)
if [ -z "$orphan" ] || [ ! -d "/proc/$orphan" ]; then
  setsid sh -c 'echo $$ >/tmp/ludash-orphan.pid; exec /opt/ludash-demo/orphan/sleep 2147483647' </dev/null >/dev/null 2>&1 &
  sleep 1
fi

replace /opt/ludash-demo/bin/sleep
replace /opt/ludash-demo/orphan/sleep
replace /usr/sbin/uhttpd
replace /sbin/netifd

if [ "${1:-}" = "--libc" ]; then
  replace /lib/libc.so
fi
