#!/bin/sh
# Simulates a package upgrade for the service-restart fixture: replaces files
# that running processes have mapped, so /proc/<pid>/maps lists them as
# "(deleted)" and the dashboard's scan flags those processes.
#
# A file is replaced the way dpkg does it: a copy is renamed over the original,
# so the running process keeps the old, now deleted, inode.
#
#   ludash-simulate-upgrade         demo services, nginx, and a process outside a service
#   ludash-simulate-upgrade --libc  also libc, which flags PID 1, sessions, and most services
#
# Run it again after restarting services to flag them again:
#   docker exec ludash-test-service-restart ludash-simulate-upgrade
set -eu

replace() {
  cp -p "$1" "$1.ludash-new"
  mv -f "$1.ludash-new" "$1"
  echo "Replaced $1"
}

replace /opt/ludash-demo/bin/ludash-demo-daemon
replace /usr/sbin/nginx

# A process in a transient scope instead of a service: listed as "outside a
# service", because the dashboard can only restart services.
systemctl stop ludash-demo-orphan.scope >/dev/null 2>&1 || true
setsid systemd-run --quiet --scope --unit=ludash-demo-orphan \
  /opt/ludash-demo/bin/ludash-demo-daemon infinity </dev/null >/dev/null 2>&1 &
# Started from the old binary above, so replace it once more for this process too.
sleep 1
replace /opt/ludash-demo/bin/ludash-demo-daemon

if [ "${1:-}" = "--libc" ]; then
  libc=$(readlink -f /lib/x86_64-linux-gnu/libc.so.6 2>/dev/null || readlink -f /lib/aarch64-linux-gnu/libc.so.6)
  replace "$libc"
fi
