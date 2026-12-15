#!/bin/sh
# Resets the root-owned Mailcow checkout to 1.0.0, with 1.1.0 released upstream.
set -eu

SRC=/opt/ludash-custom-package-managers
ORIGIN=/opt/ludash-fixtures/mailcow
INSTALL=/opt/mailcow-dockerized

git config --system user.name moo
git config --system user.email moo@cow.moo
# Only the stand-in for the upstream repository; the real one is read over HTTPS.
git config --system safe.directory "$ORIGIN/.git"

rm -rf "$ORIGIN" "$INSTALL"
git init --quiet --initial-branch=master "$ORIGIN"
install -m 755 "$SRC/mailcow-update-fixture" "$ORIGIN/update.sh"
for version in 1.0.0 1.1.0; do
  printf '%s\n' "$version" > "$ORIGIN/version"
  git -C "$ORIGIN" add -A
  git -C "$ORIGIN" commit --quiet -m "Release $version"
  git -C "$ORIGIN" tag "$version"
done

git clone --quiet "$ORIGIN" "$INSTALL"
git -C "$INSTALL" reset --quiet --hard 1.0.0
# update.sh commits local changes before every update, so HEAD is never an upstream commit.
git -C "$INSTALL" commit --quiet --allow-empty -m "Before update"
install -m 600 /dev/null "$INSTALL/mailcow.conf"
