#!/bin/sh
set -eu
runuser -u testuser -- /opt/containers/fixture.py init
exec /usr/sbin/sshd -D -e
