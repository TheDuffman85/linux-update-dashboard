# Docker test systems

The [FreeBSD pkg fixture](../../scripts/freebsd/README.md) runs separately in QEMU.

Run the commands below from the [repository root](../../README.md#development). The [Compose file](docker-compose.yml) defines the test containers and their ports.

`./run.sh test` stops running services, builds and starts 22 Docker SSH fixtures, builds the frontend, and starts the production server on `:3001`. For a dashboard running on the host, use `localhost` and the matching SSH port. From a container, use `host.docker.internal` or the Docker bridge gateway on Linux.

Shared credentials:

- User `testuser`, password `testpass`
- `Sudo password`: `testpass` for `ludash-test-ubuntu-sudo` and `ludash-test-debian-fish-sudo`, optional for most others
- `ludash-test-ubuntu-root` also accepts `root` / `testpass` for root-login banner testing
- `ludash-test-openwrt` only accepts `root` / `testpass`, as on a router

| Container | SSH Port | Package Manager / Fixture | Base |
| --- | --- | --- | --- |
| `ludash-test-ubuntu` | 2001 | APT | Ubuntu 24.04 |
| `ludash-test-fedora` | 2002 | DNF | Fedora 41 |
| `ludash-test-centos7` | 2003 | YUM | CentOS 7 |
| `ludash-test-archlinux` | 2004 | Pacman | Arch Linux |
| `ludash-test-flatpak` | 2005 | Flatpak | Ubuntu 24.04 |
| `ludash-test-snap` | 2006 | Snap | Ubuntu 24.04 |
| `ludash-test-ubuntu-sudo` | 2007 | APT with sudo password | Ubuntu 24.04 |
| `ludash-test-debian-fish` | 2008 | APT with fish shell | Debian 12 |
| `ludash-test-debian-fish-sudo` | 2009 | APT, fish, sudo password | Debian 12 |
| `ludash-test-alpine` | 2010 | APK | Alpine 3.16 |
| `ludash-test-apt-keptback` | 2011 | APT kept-back fixture | Debian 12 |
| `ludash-test-apt-snap-partial` | 2012 | APT + failing Snap fixture | Ubuntu 24.04 |
| `ludash-test-dnf-gpg-prompt` | 2013 | DNF GPG key prompt fixture | Fedora 41 |
| `ludash-test-dnf-eula-prompt` | 2014 | DNF EULA prompt fixture | Fedora 41 |
| `ludash-test-apt-dpkg-interrupted` | 2015 | APT interrupted dpkg fixture | Debian 12 |
| `ludash-test-ubuntu-root` | 2016 | APT root-login/full sudo fixture | Ubuntu 24.04 |
| `ludash-test-custom-package-managers` | 2017 | All custom package-manager examples | Ubuntu 24.04 |
| `ludash-test-deb-get` | 2018 | deb-get stand-in with local `.deb` apps, least-privilege sudoers | Debian 12 |
| `ludash-test-service-restart` | 2019 | Service restart detection with systemd; extra logins per scan result | Ubuntu 24.04 |
| `ludash-test-docker` | 2020 | Docker and Watchtower stand-ins | Debian 12 |
| `ludash-test-podman` | 2021 | Podman and Watchtower stand-ins | Debian 12 |
| `ludash-test-openwrt` | 2022 | APK and service restart detection with procd, root login | OpenWrt 25.12.0 (x86-64) |

Fixtures pin older package versions from archived or local repositories while current repos stay active, so package-manager checks report deterministic pending updates. Special fixtures cover kept-back packages, partial multi-manager failures, DNF GPG prompts, DNF EULA prompts, interrupted dpkg repair, root-login behavior, and custom package manager examples in [`examples/`](../../examples/).

## Docker and Podman

Start the two test systems from the repository root.

```bash
docker compose -f docker/test-systems/docker-compose.yml up -d --build docker podman
LUDASH_RUN_DOCKER_INTEGRATION=1 pnpm vitest run tests/server/containers.integration.test.ts
```

These fixtures bind SSH to the host's loopback interface only. Use a dashboard running on the host. Each fixture provides a simulated engine CLI with one-shot Watchtower responses and a local Unix socket for the preflight check. The tests exercise real SSH and upgrade commands. They do not pull images, run nested engines or mount the host engine socket.

1. Add `127.0.0.1:2020` for Docker or `127.0.0.1:2021` for Podman with `testuser` / `testpass`. Disable APT to isolate the container results.
2. With Watchtower disabled, check for updates. **Installed packages** lists three running containers (`web.1`, `web-1` and `cache`) and one stopped container (`archived`). `web.1` shows version `1.0.0`, the others show a digest. No container updates appear.
3. Under **Package managers**, select **Use Watchtower** for the detected engine and save.
4. Check again. Both web containers have updates, `web.1` from `1.0.0` to `1.1.0` and `web-1` between two digests. Upgrade `web.1` and verify that `web-1` still has an update. **Upgrade all** clears the remaining update.
5. Select **Include stopped containers** and check again. `archived` now has an update, too. Upgrade it and verify that it is still listed as exited.

The integration tests reset each fixture before and after each test. To restore pending updates manually, run the matching command and check again.

```bash
docker exec -u testuser ludash-test-docker /opt/containers/fixture.py reset
docker exec -u testuser ludash-test-podman /opt/containers/fixture.py reset
```

## Custom package managers

The custom package-manager container uses local npm/Python repositories and deterministic Docker Compose/Hermes/Mailcow fixtures. Build it and run every example end to end with:

```bash
docker compose -f docker/test-systems/docker-compose.yml up -d --build custom-package-managers
LUDASH_RUN_DOCKER_INTEGRATION=1 pnpm vitest run tests/server/custom-package-manager-examples.integration.test.ts
```

Import the JSON bundles from [`examples/`](../../examples/) on the dashboard's **Scripts** page. Then add the container as `localhost:2017` with `testuser` / `testpass`, disable its built-in APT manager, and run a check. Every custom example reports one update from `1.0.0` to its fixture target; **Upgrade all** installs them through the same persistent SSH workflow used for normal systems. Reset all fixtures to `1.0.0` whenever you want to repeat the test:

```bash
docker exec -u testuser ludash-test-custom-package-managers \
  /opt/ludash-custom-package-managers/reset-fixtures.sh
```

## Service restart detection

The service-restart container runs systemd as PID 1. At boot it replaces the files used by `nginx`, `ludash-demo-a`, `ludash-demo-b`, and `lxc-ludash-demo` (which matches the default skip list) and by a process outside a service, so the first refresh with **Detect services that need a restart** turned on lists them. Each login, all with password `testpass`, gives a different scan result:

| User | Scan result |
| --- | --- |
| `root` | Full scan without sudo |
| `testuser` | Full scan through the sudoers scan rule. Restarts are allowed for `nginx`, `ludash-demo-a`, and `lxc-ludash-demo`; `ludash-demo-b` has no rule, so its restart fails with a warning. |
| `denied` | sudo refuses the scan (no scan rule) |
| `partial` | Cannot run sudo, so only its own processes are scanned |
| `unsupported` | Cannot run `find`, so the scan is not available |

Restarted services no longer use replaced files. Flag them again, optionally with `--libc` to also flag systemd (PID 1), sessions, and most other services:

```bash
docker exec ludash-test-service-restart ludash-simulate-upgrade
LUDASH_RUN_DOCKER_INTEGRATION=1 pnpm vitest run tests/server/service-restart.integration.test.ts
```

## OpenWrt

The OpenWrt container runs procd as PID 1 and dropbear as the SSH server, with the tools of a stock image: it has no `sudo`, `base64`, `nohup`, or `nproc`. Only loopback is configured in OpenWrt, so that Docker's network stays in place. Like the other fixtures, it binds SSH to the host's loopback interface.

Add `127.0.0.1:2022` with `root` / `testpass`. The 25.12.0 image is behind its package feeds, so a check lists real updates. At boot, files used by `ludash-demo`, `uhttpd`, `network` (on the default skip list), and a process outside a service are replaced. Flag them again after a restart, optionally with `--libc` to flag procd and every service:

```bash
docker exec ludash-test-openwrt ludash-simulate-upgrade
LUDASH_RUN_DOCKER_INTEGRATION=1 pnpm vitest run tests/server/openwrt.integration.test.ts
```

## Integration tests

Most test users are restricted through least-privilege sudoers allowlists in [`docker/test-systems/sudoers/`](sudoers/). Selected-package operations use reviewed argument wildcards only where a fixture needs them.

Docker integration tests are opt-in, for example:

```bash
LUDASH_RUN_DOCKER_INTEGRATION=1 pnpm vitest run tests/server/apt-sudo-password.integration.test.ts
LUDASH_RUN_DOCKER_INTEGRATION=1 pnpm vitest run tests/server/secret-env.integration.test.ts
LUDASH_RUN_DOCKER_INTEGRATION=1 pnpm vitest run tests/server/deb-get.integration.test.ts
```
