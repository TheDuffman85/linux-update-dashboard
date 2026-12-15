# Disposable FreeBSD test system

Run `./scripts/freebsd/start.sh` from the repository root on Linux. You need Bash, curl, sha256sum, xz, bsdtar with ISO writing support, ssh-keygen, and qemu-system-x86_64 with user networking. The first run downloads and verifies the official FreeBSD 14.5 amd64 cloud image. Allow 4 GB of disk space in `data/freebsd` and 1 GB of guest RAM. QEMU uses KVM when available and falls back to software emulation.

Wait for **FreeBSD pkg ready** followed by **Starting sshd** in the serial console. Network and first-boot update timeouts are expected because the guest has no external network access. The guest builds two versions of a harmless package that installs a text file. It installs version 1.0 and publishes 2.0 in a local repository.

Connect a dashboard running on the host to `127.0.0.1`, port `2245`, as `root` with the generated private key `data/freebsd/id_ed25519`. Each boot creates new SSH host keys. Verify the fingerprint against the serial console. Check for updates and upgrade `ludash-demo`, or run the integration test in another terminal on a fresh boot.

```sh
LUDASH_RUN_FREEBSD_INTEGRATION=1 pnpm test tests/server/freebsd.integration.test.ts
```

The fixture uses `/bin/tcsh` for SSH logins. The test checks multiline commands, stdin delivery, output from a four-second job, cancellation of a child that ignores TERM, and locked updates before upgrading the demo package.

Set `SSH_PORT` in both terminals to change the forwarded port. Press Ctrl+A then X in the console to stop QEMU. Restart the script to reset the upgrade. The cached image and client key remain on disk. This fixture runs stock FreeBSD. The pfSense checks use simulated data in `tests/server/pkg.test.ts`.
