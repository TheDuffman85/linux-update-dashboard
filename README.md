<div align="center">
  <img src="assets/logo.svg" alt="Linux Update Dashboard Logo" width="250" />
</div>

<div align="center">

[![Build](https://img.shields.io/github/actions/workflow/status/TheDuffman85/linux-update-dashboard/release.yml?style=flat-square&logo=github&label=build)](https://github.com/TheDuffman85/linux-update-dashboard/actions/workflows/release.yml)
[![Trivy Scan](https://img.shields.io/github/actions/workflow/status/TheDuffman85/linux-update-dashboard/trivy-scan.yml?style=flat-square&logo=aqua&label=security)](https://github.com/TheDuffman85/linux-update-dashboard/actions/workflows/trivy-scan.yml)
[![GitHub License](https://img.shields.io/github/license/TheDuffman85/linux-update-dashboard?style=flat-square&logo=github)](https://github.com/TheDuffman85/linux-update-dashboard/blob/main/LICENSE)
[![GitHub last commit](https://img.shields.io/github/last-commit/TheDuffman85/linux-update-dashboard?style=flat-square&logo=github)](https://github.com/TheDuffman85/linux-update-dashboard/commits/main)
[![Latest Container](https://img.shields.io/badge/ghcr.io-latest-blue?style=flat-square&logo=github)](https://github.com/users/TheDuffman85/packages/container/package/linux-update-dashboard)

</div>

# Linux Update Dashboard

A self-hosted web app for managing Linux and FreeBSD package updates across multiple servers. Connect over SSH, check for updates, and apply maintenance from one browser dashboard.

[Quick start](#quick-start) · [Docker](#docker) · [Configuration](#environment-variables) · [API](API.md) · [Scripts](SCRIPTS.md) · [Development](#development)

## Features

- Check for updates across APT, DNF, YUM, Pacman, APK, pkg, Flatpak, Snap, deb-get, Docker, Podman, and [custom package managers](#supported-package-managers). See security updates, installed packages, reboot requirements, and [distribution support](#distribution-lifecycle-warnings).
- Group systems, filter by status, and [roll out upgrades in priority order](#dashboard-groups-and-upgrade-priorities). Choose individual packages or monitor [read-only systems](#read-only-systems).
- Review [repository changes](#repository-sources), [restart affected services](#service-restarts), and follow live command output and activity history.
- [Schedule maintenance](#scheduling-and-upgrade-priorities), run [custom scripts](#script-customization-and-sudoers), and send [notifications](#notifications) via email, Gotify, MQTT, ntfy, Telegram, WxPusher, or webhooks.
- Reuse encrypted SSH credentials, verify host keys, and connect through ProxyJump. Manage [access](#authentication-and-api) with local accounts, TOTP, passkeys, OpenID Connect, and API tokens.
- Choose from ten languages, customize the branding, colors, and font, and add [links to your other tools](#custom-links).

## Screenshots

<p>
  <a href="screenshots/14.png"><img src="screenshots/14.png" alt="Dashboard in Grid view with group badges and upgrade buttons" width="48%"></a>
  <a href="screenshots/12.png"><img src="screenshots/12.png" alt="Upgrade Systems dialog with each system expanded to show its package updates" width="48%"></a>
</p>
<p>
  <a href="screenshots/2.png"><img src="screenshots/2.png" alt="System Detail" width="48%"></a>
  <a href="screenshots/11.png"><img src="screenshots/11.png" alt="Scripts list with the steps of a custom APT check expanded" width="48%"></a>
</p>

<details>
<summary>Show more screenshots</summary>

<p>
  <a href="screenshots/1.png"><img src="screenshots/1.png" alt="Dashboard in List view with system status and pending updates" width="48%"></a>
  <a href="screenshots/3.png"><img src="screenshots/3.png" alt="Dashboard Edit mode with system actions, priorities, and a hidden system" width="48%"></a>
</p>
<p>
  <a href="screenshots/4.png"><img src="screenshots/4.png" alt="Edit System form with tabs for the connection, package managers, scripts, custom links, and options" width="48%"></a>
  <a href="screenshots/13.png"><img src="screenshots/13.png" alt="Sudoers Setup showing a template with unresolved command paths" width="48%"></a>
</p>
<p>
  <a href="screenshots/5.png"><img src="screenshots/5.png" alt="Credentials" width="48%"></a>
  <a href="screenshots/6.png"><img src="screenshots/6.png" alt="Add Credential" width="48%"></a>
</p>
<p>
  <a href="screenshots/7.png"><img src="screenshots/7.png" alt="Notifications" width="48%"></a>
  <a href="screenshots/8.png"><img src="screenshots/8.png" alt="Add Notification" width="48%"></a>
</p>
<p>
  <a href="screenshots/9.png"><img src="screenshots/9.png" alt="Profile settings for language, time format, theme, and sign-in options" width="48%"></a>
  <a href="screenshots/15.png"><img src="screenshots/15.png" alt="API tokens with permissions" width="48%"></a>
</p>
<p>
  <a href="screenshots/10.png"><img src="screenshots/10.png" alt="Schedules" width="48%"></a>
  <a href="screenshots/16.png"><img src="screenshots/16.png" alt="Custom link editor with a hostname placeholder and Grafana URL preview" width="48%"></a>
</p>

</details>

## Quick Start

> [!CAUTION]
> **Use on trusted networks only.** Do not expose the dashboard directly to the internet. For remote access, use HTTPS, a hardened reverse proxy, authentication, and network restrictions such as a VPN or firewall. Passkeys and clipboard actions require a secure browser context.

Use [Docker](#docker) or run from source with Node.js 26.15.1 and pnpm 12.31.0. You need SSH access to the hosts you want to manage.

**Generate the encryption key once and store it securely.** Reuse the same `LUDASH_ENCRYPTION_KEY` on every start. Changing it makes stored credentials unreadable.

```bash
git clone https://github.com/TheDuffman85/linux-update-dashboard.git
cd linux-update-dashboard

corepack enable
corepack prepare pnpm@12.31.0 --activate
pnpm install

export LUDASH_ENCRYPTION_KEY=$(openssl rand -base64 32)
pnpm run dev
```

Open `http://localhost:5173` and create the first administrator account. Add an SSH credential under **Credentials**, then choose **Add System** on the dashboard. Verify the SSH host key fingerprint before approving it. The development server proxies API calls to port `3001`.

For production, build the app and serve both the UI and API on port `3001`.

```bash
pnpm run build
NODE_ENV=production pnpm run start
```

## Docker

Keep the generated encryption key with your deployment secrets and reuse it with the `ludash_data` volume.

```bash
export LUDASH_ENCRYPTION_KEY=$(openssl rand -base64 32)
export LUDASH_BASE_URL=http://localhost:3001

docker run -d \
  --name linux-update-dashboard \
  -p 3001:3001 \
  -e LUDASH_ENCRYPTION_KEY=$LUDASH_ENCRYPTION_KEY \
  -e LUDASH_BASE_URL=$LUDASH_BASE_URL \
  -v ludash_data:/data \
  ghcr.io/theduffman85/linux-update-dashboard:latest
```

Open `http://localhost:3001` to create the administrator account. Set `LUDASH_BASE_URL` to the URL users and integrations use. Behind a reverse proxy, use the public HTTPS URL and set `LUDASH_TRUST_PROXY=true`. Configure HSTS at the TLS proxy if needed.

Use the [rootless image](#rootless-image) if the container must start without root. Both images include a health check at `GET /api/health`. Only loopback requests bypass authentication.

### Docker Compose

Set `LUDASH_ENCRYPTION_KEY`, save the following as `compose.yaml`, and run `docker compose up -d`.

```yaml
services:
  dashboard:
    image: ghcr.io/theduffman85/linux-update-dashboard:latest
    container_name: linux-update-dashboard
    restart: unless-stopped
    ports:
      - "3001:3001"
    volumes:
      - dashboard_data:/data
    environment:
      - LUDASH_ENCRYPTION_KEY=${LUDASH_ENCRYPTION_KEY}
      - LUDASH_DB_PATH=/data/dashboard.db
      - LUDASH_BASE_URL=http://localhost:3001
      - TZ=Europe/Berlin
      - NODE_ENV=production
      # Reverse proxy:
      # - LUDASH_BASE_URL=https://dashboard.example.com
      # - LUDASH_TRUST_PROXY=true

volumes:
  dashboard_data:
```

For Docker Secrets, replace the `LUDASH_ENCRYPTION_KEY` environment entry with `LUDASH_ENCRYPTION_KEY_FILE=/run/secrets/ludash_encryption_key`. Add the following to the Compose file, merging the `dashboard` settings with the service above.

```yaml
services:
  dashboard:
    secrets:
      - ludash_encryption_key

secrets:
  ludash_encryption_key:
    file: ./secrets/ludash_encryption_key.txt
```

Save the same key in the secret file before starting. For `docker run`, mount it read-only at the configured path.

For local builds, copy [docker/docker-compose.yml](docker/docker-compose.yml) to `docker/compose.local.yaml`, replace the placeholder key with `${LUDASH_ENCRYPTION_KEY}`, and set the base URL. Run `docker compose -f docker/compose.local.yaml up -d --build`.

### Running without root

The regular image starts as root to give the database directory to `node` (`1000:1000`), then runs the dashboard as that user. Bind mounts also change ownership on the host. Use a dedicated writable directory such as `/data` and make `*_FILE` secrets and `NODE_EXTRA_CA_CERTS` readable by `node`.

If you drop all capabilities, add back `CHOWN`, `SETUID`, and `SETGID` or use the [rootless image](#rootless-image). For mounts that block ownership changes, set ownership on the host. Publish low ports with `-p 80:3001`. Run CLI commands as `node` with `docker exec -it -u node linux-update-dashboard node dist/server/cli.js list-users`.

### Rootless image

The rootless image starts as `node` (`1000:1000`), leaves file ownership unchanged and needs no added capabilities.

| Image | Tags |
| --- | --- |
| Regular | `latest`, `<version>`, `dev` |
| Rootless | `latest-rootless`, `<version>-rootless`, `dev-rootless` |

A new named volume needs no preparation. A bind-mounted directory must belong to `1000:1000` before the first start; otherwise Docker creates it as root, and the container exits with `/data is not writable by user 1000:1000`:

```bash
mkdir -p ./data && sudo chown 1000:1000 ./data
```

Volumes already owned by `1000:1000` work as-is. For older root-owned data, stop the container and use the command for your mount type.

```bash
# Named volume
docker run --rm -v ludash_data:/data alpine chown -R 1000:1000 /data
# Bind mount
sudo chown -R 1000:1000 ./data
```

With rootless Docker or Podman, change the ownership inside the user namespace instead, for example `podman unshare chown -R 1000:1000 ./data`. Use the rootless tag for one-off commands on the same volume as well, such as the command-line restore under [Backup and restore](#backup-and-restore), so new files do not belong to root again. `docker exec` already runs as `1000:1000`.

On Kubernetes, let `fsGroup` set the ownership of the volume:

```yaml
spec:
  securityContext:
    runAsUser: 1000
    runAsGroup: 1000
    runAsNonRoot: true
    fsGroup: 1000
    fsGroupChangePolicy: OnRootMismatch
    seccompProfile:
      type: RuntimeDefault
  containers:
    - name: linux-update-dashboard
      image: ghcr.io/theduffman85/linux-update-dashboard:latest-rootless
      securityContext:
        allowPrivilegeEscalation: false
        capabilities:
          drop: ["ALL"]
```

`/data` in the rootless image also belongs to group `0`, so platforms that assign a random UID with GID `0`, such as OpenShift, can use it. To build the rootless image locally, add `target: rootless` under `build:` in [`docker/docker-compose.yml`](docker/docker-compose.yml).

## Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `LUDASH_ENCRYPTION_KEY` | Yes | - | Secret used for stored credential and notification-secret encryption. Raw 32-byte base64 keys are used directly; other values are derived with PBKDF2-SHA256. |
| `LUDASH_ENCRYPTION_KEY_FILE` | No | - | Docker Secrets/file alternative for `LUDASH_ENCRYPTION_KEY`. Do not set both. |
| `LUDASH_DB_PATH` | No | `./data/dashboard.db` | SQLite database path. Docker images default this to `/data/dashboard.db`. |
| `LUDASH_SECRET_KEY` | No | auto-generated | JWT session signing secret, persisted to `.secret_key` next to the database when omitted. |
| `LUDASH_SECRET_KEY_FILE` | No | auto-generated | File alternative for `LUDASH_SECRET_KEY`. Do not set both. |
| `LUDASH_PORT` | No | `3001` | HTTP server port. |
| `LUDASH_HOST` | No | `0.0.0.0` | HTTP bind address. |
| `LUDASH_BASE_URL` | Recommended | `http://localhost:3001` | Public URL used for WebAuthn/OIDC and integration URLs such as Home Assistant `entity_picture`/`origin.url`. |
| `LUDASH_TRUST_PROXY` | No | `false` | Trust `X-Forwarded-*` headers behind a reverse proxy. Use `true` for one proxy, or the number of proxies in a chain (for example `2` for a CDN in front of nginx), so the client IP is read from the right `X-Forwarded-For` entry. |
| `TZ` | No | `UTC` | IANA timezone for the container/process, UI time display, and cron schedules. |
| `LUDASH_LOG_LEVEL` | No | `info` | `debug`, `info`, `warn`, or `error`. Debug adds SSH diagnostics and scheduler refresh logs. |
| `LUDASH_DEFAULT_CACHE_HOURS` | No | `12` | Startup default for cache reuse hours. User settings can override runtime behavior. |
| `LUDASH_DEFAULT_SSH_TIMEOUT` | No | `30` | Startup default SSH connect timeout in seconds. |
| `LUDASH_DEFAULT_CMD_TIMEOUT` | No | `120` | Startup default SSH command timeout in seconds. |
| `LUDASH_MAX_SSH_TIMEOUT` | No | `120` | Maximum SSH timeout accepted by settings/API. |
| `LUDASH_MAX_CMD_TIMEOUT` | No | `600` | Maximum command timeout accepted by settings/API. |
| `LUDASH_MAX_CONCURRENT_CONNECTIONS` | No | `5` | Startup default for simultaneous SSH connections. User settings can override runtime behavior. |
| `LUDASH_MIN_SCHEDULE_INTERVAL_MINUTES` | No | `5` | Minimum interval accepted for cron schedules. |
| `VITE_MIN_SCHEDULE_INTERVAL_MINUTES` | No | `5` | Build-time client hint for schedule interval warnings; set it to match `LUDASH_MIN_SCHEDULE_INTERVAL_MINUTES` when customizing. |
| `LUDASH_WATCHTOWER_IMAGE` | No | `docker.io/nickfedor/watchtower` | Registry and name of the Watchtower image used for [Docker and Podman](#docker-and-podman) updates, without a tag (for example `registry.example.com/nickfedor/watchtower`). Include the registry, because Podman may not resolve short names. An invalid value stops startup. |
| `LUDASH_WATCHTOWER_TAG` | No | `1.25.0` | Tag of the Watchtower image. An invalid value stops startup. If a version formats its `--porcelain json` report differently, upgrades are reported as failed even if containers were updated. A minimum image age requires support for `--cooldown-delay`. |
| `LUDASH_EOL_CATALOG_FILE` | No | - | Custom distribution lifecycle catalog used by `pnpm run generate:eol` and `pnpm run build`. |
| `NODE_EXTRA_CA_CERTS` | No | - | Additional PEM CA bundle for outbound TLS targets such as OIDC, SMTP, Gotify, ntfy, or webhooks. |
| `NODE_ENV` | No | - | Set to `production` to serve the built SPA from the backend. |

For secret-backed settings, do not set both `VAR` and `VAR_FILE`; startup fails with a configuration error when both are present for the same setting.

### Authentication settings from the environment

Each variable below overrides and locks its setting without changing the saved value. Remove the variable and restart to restore the saved setting. Empty variables have no effect. Invalid values stop startup.

| Variable | Setting | Notes |
|----------|---------|-------|
| `LUDASH_OIDC_ISSUER` | Issuer URL | `http://` or `https://` URL. Must be set together with `LUDASH_OIDC_CLIENT_ID`. |
| `LUDASH_OIDC_CLIENT_ID` | Client ID | Must be set together with `LUDASH_OIDC_ISSUER`. |
| `LUDASH_OIDC_CLIENT_SECRET` | Client secret | `LUDASH_OIDC_CLIENT_SECRET_FILE` is supported for Docker Secrets. Never returned by the API. |
| `LUDASH_OIDC_SCOPE` | Scopes | Space-separated; must include `openid`. |
| `LUDASH_OIDC_GROUPS_CLAIM` | Groups claim | Default `groups`. |
| `LUDASH_OIDC_ADMIN_GROUPS` | Admin groups | Comma-separated. |
| `LUDASH_OIDC_READ_ONLY_GROUPS` | Read-only groups | Comma-separated. |
| `LUDASH_OIDC_UNMATCHED_ROLE` | Access for unmatched users | `deny`, `admin`, or `read-only`. |
| `LUDASH_OIDC_END_SESSION` | Sign out of the identity provider on logout | `true` or `false`. Default `false`. |
| `LUDASH_OIDC_BACKCHANNEL_LOGOUT` | End sessions when signing out at the identity provider | `true` or `false`. Default `false`. |
| `LUDASH_OIDC_AUTO_LOGIN` | Sign in with SSO automatically | `true` or `false`. Default `false`. Only active while OIDC is configured and password login is disabled. |
| `LUDASH_OIDC_AUTO_LINK_USERNAME` | Link existing accounts by username | `true` or `false`. Default `false`. See [Linking local and SSO sign-in](#linking-local-and-sso-sign-in). |
| `LUDASH_PASSWORD_LOGIN_ENABLED` | Password login | `true` or `false`. |

```yaml
services:
  linux-update-dashboard:
    environment:
      - LUDASH_OIDC_ISSUER=https://auth.example.com/application/o/ludash/
      - LUDASH_OIDC_CLIENT_ID=ludash
      - LUDASH_OIDC_CLIENT_SECRET=${LUDASH_OIDC_CLIENT_SECRET}
      - LUDASH_OIDC_ADMIN_GROUPS=ludash-admins
      - LUDASH_PASSWORD_LOGIN_ENABLED=false
```

Disabling password login requires a configured OIDC issuer and client ID or an enabled administrator with a passkey. If the provider becomes unavailable, set `LUDASH_PASSWORD_LOGIN_ENABLED=true` and restart. Existing password hashes are preserved.

## Authentication and API

Manage password login and OpenID Connect (OIDC) under **Settings > Authentication** or [pin settings with environment variables](#authentication-settings-from-the-environment). Users can register passkeys and enable TOTP for password sign-ins under **Settings > Profile**.

**Read-only users** can view systems, updates, and history. They can only change their own profile and cannot run maintenance. Their tokens are also read-only.

### OpenID Connect

Register `{LUDASH_BASE_URL}/api/auth/oidc/callback` with your provider. Configure the issuer, client ID, and scopes including `openid`. A failed startup connection is retried every minute.

| Option | Behavior |
| --- | --- |
| Group mapping | The configured claim (default `groups`) comes from the ID token or UserInfo. Admin membership takes precedence. Unmatched users are denied by default. Check older installations, which may still grant admin access. |
| Sign out of the identity provider | Register `{LUDASH_BASE_URL}/login` as a post-logout redirect. Requires `end_session_endpoint`. |
| Back-channel logout | Register `{LUDASH_BASE_URL}/api/auth/oidc/backchannel-logout`. The provider must reach this URL and send a signed logout token. |
| Automatic SSO | Requires password login to be disabled. Visit `/login?local=1` to bypass the redirect and use a passkey. |

### API tokens

Create tokens in **Settings > API Tokens**. Grant only the [permissions](API.md#token-permissions) the integration needs. **Protect tokens that can add or edit systems like administrator passwords.** They can direct stored SSH credentials to another host.

These tokens can only use credentials with **Allow use by API** turned on under **Credentials**. It is off by default, also for credentials saved before this option existed. Without it, a token cannot see the credential, add a system with it, or change the connection of a system that uses it.

See [API.md](API.md) for examples, limits, and endpoints. Back up the database before upgrading from a version without token permissions if you might need to roll back.

### Linking to systems

Link directly to `{LUDASH_BASE_URL}/systems/<id>` or use the following dashboard parameters.

| Parameter | Effect |
|---|---|
| `host=<hostname>` | Shows the systems whose hostname or `hostname:port` matches the value exactly, ignoring case. System names are not matched. It is the same as searching for `host:<hostname>`. |
| `search=<text>` | Opens the dashboard with that text in the search field, including `is:` and `host:` filters. A term in double quotes, such as `"host:prod"`, is searched for as text. |
| `redirect=1` | Together with `host` or `search`: opens the system's page directly when exactly one system matches. With no match or several matches, the filtered dashboard opens instead. |

```text
{LUDASH_BASE_URL}/dashboard?host=web1.example.com
{LUDASH_BASE_URL}/dashboard?host=web1.example.com:2222&redirect=1
{LUDASH_BASE_URL}/dashboard?search=debian
```

Searches can match hidden systems. `host` takes precedence over `search`. You can bookmark or share the current search URL.

### Custom links

Custom links open other tools for a system, such as its monitoring page or a remote console, with the system's values filled in. Add them on the **Custom links** page. The URL can use these placeholders:

| Placeholder | Value |
|---|---|
| `{{id}}` | The system's ID in the dashboard |
| `{{name}}` | The system's name |
| `{{hostname}}` | The hostname or IP address the dashboard connects to |
| `{{port}}` | The SSH port |
| `{{username}}` | The SSH user |

```text
https://librenms.example.com/device/{{hostname}}
https://grafana.example.com/d/node?var-instance={{hostname}}
ssh://{{username}}@{{hostname}}:{{port}}
```

Values are URL-encoded, so a system's name cannot add to or change the URL around it. An IPv6 hostname in the host part of the URL is put in brackets, as in `https://[fd00::1]/`. The URL must start with a scheme such as `https://` or `ssh://`; `javascript:`, `data:`, `vbscript:`, `file:`, and `blob:` links are refused.

- To offer a link **on every system**, star it on the **Custom links** page. This includes systems you add later.
- To choose links **for one system**, edit the system and switch them on in the **Custom links** tab. You can also do this while adding a system. Starred links always apply to every system.

Open a system's links with the links button next to **Edit** on the system page or next to the activity shortcut on the dashboard. The button appears only when the system has links. Each link opens in a new tab.

Drag links on the **Custom links** page to change their order for all systems. To give one system its own order, drag them in its **Custom links** tab instead. New links go at the end. Choose **Use default order** to follow the page order again.

Read-only users can open links but cannot change them. A duplicate inherits the original system's links. API tokens with the `systems:edit` permission can choose a system's links but cannot manage the links themselves.

Custom links are on by default. To turn them off, clear **Custom links** under **Settings > General > Features**. This hides the links buttons, the **Custom links** tab, and the **Custom links** page. Your links and each system's choices are kept, and they come back when you turn the feature on again.

### Users and Profile

- **Settings > Users** lets administrators manage local roles, reset passwords and MFA, and disable or delete accounts. Resets and account removal end sessions. Disabled accounts lose API access. SSO-only users reappear on their next sign-in with the role assigned by the provider.
- **Settings > Profile** lets each user manage sign-in methods, language, time format, theme, and their [Telegram accounts](#commands). Saved preferences follow the account. **Settings > General** sets language and time defaults and the notification language.

Administrators cannot disable, delete, or change their own account under **Users**. At least one enabled administrator must remain, with a passkey if passkeys are the only sign-in method. See [Recovering access](#recovering-access).

### Linking local and SSO sign-in

Sign in locally, open **Settings > Profile > Single sign-on > Link SSO identity**, sign in with your provider, then confirm with your local password and TOTP if enabled. Each account can link one allowed identity, identified by issuer and subject (`iss` and `sub`).

If the identity already has an SSO account, linking merges it into the local account. The merged account keeps the SSO tokens and the local display preferences. Disabled SSO accounts cannot be merged.

- **Password and passkey sessions** use the local role. **SSO sessions** use the provider role, can see only SSO-issued tokens, and cannot change local credentials or the link.
- **Removing someone from the provider leaves local sign-in active.** Disable the account in **Settings > Users** to block both methods. Keep an unlinked emergency administrator account.
- **Unlinking** from Profile or via another administrator ends sessions. SSO tokens follow the local role and lose write access if either role was read-only. The next SSO sign-in creates a separate account. Relink accounts if the issuer changes. You cannot unlink an identity that provides the last administrator access.

> [!WARNING]
> **Link existing accounts by username** (`LUDASH_OIDC_AUTO_LINK_USERNAME=true`) skips local password confirmation for matching `preferred_username` values. Anyone assigned a matching username could link to that account. Enable this only during a migration with provider-controlled usernames, then disable it. The dashboard logs these links as unverified. The dashboard skips disabled, linked, or previously unlinked accounts and those created while the option is enabled.

### Recovering access

To recover an enabled local administrator account, run these commands on the host. Replace `admin` with the username from `list-users`.

```bash
docker exec -it linux-update-dashboard node dist/server/cli.js list-users
docker exec -it linux-update-dashboard node dist/server/cli.js reset-password admin
```

`reset-password` prints a temporary password that must be changed at the next sign-in and ends the account's sessions, like a reset under **Settings > Users**. The dashboard can keep running. Options:

- `--reset-mfa` also removes the account's TOTP and passkeys.
- `--enable-password-login` turns password login back on if it was turned off in Settings, for example when the passkey or the identity provider that replaced it is no longer available. If `LUDASH_PASSWORD_LOGIN_ENABLED` sets it, change that variable instead.

SSO-only accounts and disabled accounts cannot be reset this way. Without Docker, run `node dist/server/cli.js` from the installation directory with the dashboard's environment variables (at least `LUDASH_DB_PATH` and `LUDASH_ENCRYPTION_KEY`), or `pnpm run cli <command>` during development, for example `pnpm run cli reset-password admin --reset-mfa`.

### Backup and restore

Administrators can download an encrypted backup of the running dashboard under **Settings > Backup**. **Keep the backup password safe.** Restoring requires that password, even when moving to an instance with a different `LUDASH_ENCRYPTION_KEY`.

To take backups on a schedule, run the `backup` command, for example from cron on the host. It writes to a `backups` folder next to the database (`/data/backups` in Docker), or to the file given with `--output`. The password is read from the file given with `--password-file`, from `LUDASH_BACKUP_PASSWORD`, or asked for:

```bash
docker exec -it linux-update-dashboard node dist/server/cli.js backup
```

Under **Settings > Backup**, choose the file, enter its password, and select what to restore. **Selected data is replaced, and running maintenance is interrupted.** Restoring systems includes groups, credentials, links, and update history. Restoring notifications includes the Telegram bot and the MQTT setup, which may allow installing updates. If systems are restored without schedules, notifications, or users, or the other way round, their system lists match systems by name, address, and port. Systems that are gone or cannot be told apart are removed from the lists. Restoring accounts signs everyone out.

Choose **Restart and restore now** or wait for the next startup. You can cancel a pending restore until then. A failed restore keeps the current database and sets the backup aside in `restore-failed-<time>`.

For backups over the 256 MiB upload limit, stop the dashboard and restore from the same volume. Omitting `--only` restores everything.

```bash
docker stop linux-update-dashboard
docker run --rm -it -v ludash_data:/data -e LUDASH_ENCRYPTION_KEY=$LUDASH_ENCRYPTION_KEY \
  ghcr.io/theduffman85/linux-update-dashboard:latest \
  node dist/server/cli.js restore /data/backups/ludash-backup-20260101T030000Z.ludashbackup --only systems,schedules
docker start linux-update-dashboard
```

Either way, the database is first copied to a `before-restore-<time>` folder next to it.

## Supported Package Managers

| Package Manager | Distributions |
| --- | --- |
| APT | Debian, Ubuntu, Linux Mint |
| DNF | Fedora, RHEL 8+, AlmaLinux, Rocky |
| YUM | CentOS, older RHEL |
| Pacman | Arch Linux, Manjaro |
| APK | Alpine Linux, [OpenWrt](#openwrt) 25.12 and later |
| pkg | FreeBSD, pfSense (firmware upgrades opt-in) |
| Flatpak | Any cross-distribution host |
| Snap | Any cross-distribution host |
| [deb-get](https://github.com/wimpysworld/deb-get) | Debian and Ubuntu hosts with deb-get installed |
| Docker, Podman | Container inventory with optional [Watchtower updates](#docker-and-podman) |
| Custom | User-defined scripts and parser rules |

The connection test and first update check detect package managers over SSH. When you add or edit a system, the **Package managers** tab lists what was found: use the switches to choose which ones the dashboard uses there, **Settings** to change how they behave, and **Detect again** to look for new ones. Changes to detector scripts, manager defaults, or the SSH target (address, login, host key, or jump host), and dashboard updates that add a built-in manager, trigger detection at the next check. After installing a new package manager on a host, detect again yourself.

Per-system options include APT `upgrade` or `full-upgrade`, DNF `upgrade` or `distro-sync`, metadata refresh settings, and optional handling of DNF/YUM GPG key and EULA prompts.

To stop using a manager everywhere, for example Docker, turn it off under **Package managers** on the **Scripts** page. No system then detects, checks, or upgrades it, and updates found with it are discarded. Its scripts and the systems' settings are kept. An upgrade or check that is already running finishes its current command and skips the rest of that manager, even if you turn it on again meanwhile. Queued upgrades only upgrade the managers they were queued for, so one with no updates left fails without changing the system. After you turn it on again, each system looks for it at its next update check.

A missing configured manager stays visible as **Not detected**. Removing it here deletes its settings, secret assignments, and script choices. Removing it in the **Scripts** tab resets only its script choices.

Held or pinned updates are marked as kept back. Auto-hide excludes them from pending counts until the hold is lifted. They cannot be upgraded individually. If a lookup fails, check the warning in the activity log. Previously detected pins remain in effect until a successful check.

### OpenWrt

OpenWrt 25.12 and later is supported through its APK package manager. Earlier releases use `opkg` and have reached end of life; add them with a [custom package manager](SCRIPTS.md#custom-package-managers). No extra packages are needed on the router.

Connect as `root`, the default login. Update checks, package upgrades, repository files in `/etc/apk/repositories.d`, reboots, release [lifecycle warnings](#distribution-lifecycle-warnings), and [service restarts](#service-restarts) work as on other systems.

Package upgrades are stored on the router's writable overlay and do not replace the firmware image. Check the free space first, and use OpenWrt's own sysupgrade to update the kernel or move to a new release.

### Docker and Podman

The dashboard lists all containers, including stopped ones, as the SSH user without sudo. If that user cannot access an engine, detection shows a warning and skips the engine, unless it was detected before. Fix the access, then use **Package managers → Detect again** and save. The generated sudoers file grants no engine access.

The installed version is the one the image names in its `org.opencontainers.image.version` label. The label is only used if the image also names its source, because images inherit labels from their base image. Without a usable label, the list shows the start of the image digest, such as `sha256:7d9160871587`, or of the image ID for images without a digest. This reads the local engine only and pulls nothing. An image you build yourself can still show the version of its base image.

- **Docker:** the SSH user needs access to the daemon socket, usually through the `docker` group. [Membership grants root-level privileges](https://docs.docker.com/engine/install/linux-postinstall/). Reconnect after changing it.
- **Podman:** rootless containers are separate for each user, so connect as the account that owns them. Otherwise the list can be empty without a warning. If `docker` is an alias for Podman, disable one of the two managers.

#### Container updates

Update checks and upgrades need [Watchtower](https://github.com/nicholas-fedor/watchtower), which is off by default. Select **Use Watchtower** under **Package managers → Docker or Podman**. The dashboard then starts `docker.io/nickfedor/watchtower:1.25.0` for each check and upgrade and removes the helper container afterwards. To use another tag or a mirror, set the `LUDASH_WATCHTOWER_*` [environment variables](#environment-variables).

- **Engine access:** Watchtower gets control of the local engine through `/var/run/docker.sock`. Podman needs its Docker-compatible socket at `/run/podman/podman.sock` for root or `$XDG_RUNTIME_DIR/podman/podman.sock` for other users.
- **Checks** may pull images. By default, only running containers are monitored.
- **Include stopped containers** also covers containers that were created but never started or have exited, including one-off and forgotten ones. Upgrades recreate them with the new image and leave them stopped. To exclude one, set its label `com.centurylinklabs.watchtower.enable` to `false`.
- **Upgrades** can recreate containers and their dependents. **Upgrade all**, including scheduled runs, covers every container Watchtower monitors. Review the [Podman recreation limits](https://watchtower.nickfedor.com/configuration/docker-connection/#recreating-containers-on-podman) first.
- **Minimum image age (hours)** holds back newer images, including security fixes. The age counts from the build date, and images without one are held back. Checks still pull held-back images, so running `docker compose up` yourself can start them early. Watchtower's `cooldown-delay` container label cannot shorten the minimum.
- **Additional Watchtower options** are added to every check and upgrade, for example `--cleanup --stop-timeout 1m` or `--disable-containers=db,cache`. Use the long form of the [Watchtower options](https://watchtower.nickfedor.com/latest/configuration/introduction/). `--rolling-restart` is left out of checks, which do not support it. To set a default for all systems, edit Docker or Podman under **Scripts → Package managers** and change `watchtowerArgs`. A system with its own value ignores the default, and an empty value turns it off for that system. The options are stored and shown in plain text. Options that the dashboard controls are rejected, such as `--run-once`, `--monitor-only`, `--include-stopped`, `--cooldown-delay`, and `--schedule`. So are `--label-take-precedence`, which would let container labels turn a check into an upgrade, `--revive-stopped`, which would start stopped containers, `--trace`, notification options, and Git passwords and tokens.

#### Private registries

Choose **Add registry** under **Use Watchtower**, enter the host, such as `ghcr.io` or `docker.io` for Docker Hub, and select a credential:

- **User / Password** is the usual choice. The password can be an access token.
- **Secret** holds only a token, for registries that accept one with any username, such as GitHub or GitLab with a personal access token. It does not work for Docker Hub, GitLab deploy tokens, or robot accounts.

Assignments are separate for each system and engine. Use pull-only accounts where possible, and only assign credentials to hosts and Watchtower images you trust. During checks and upgrades, the logins are stored on the host in a temporary, owner-only file in `/tmp`. Engines with their own `/tmp`, such as Docker installed from Snap, cannot read it, and SELinux policy must allow access. Pulling the Watchtower image itself uses the engine's own login.

### FreeBSD and pfSense

The SSH account must accept non-interactive shell commands. On a new FreeBSD host, run `pkg bootstrap` as root first. Refreshing the catalogue and upgrading packages require root or sudo. The dashboard does not run `freebsd-update`. Regenerate existing sudoers rules after upgrading the dashboard.

On pfSense, the dashboard checks for updates but does not install them by default. To allow firmware upgrades for one firewall, select **Package managers → pkg → Allow pfSense firmware upgrades** and save. **Upgrade all**, including scheduled runs, then runs `pfSense-upgrade -y` on the firewall's configured branch.

- The firewall can reboot and interrupt SSH. Back up the configuration, plan for downtime, and review [Netgate's upgrade procedure](https://docs.netgate.com/pfsense/en/latest/install/upgrade-guide-update.html).
- If monitoring is lost, check the firewall version and upgrade log before retrying.
- Upgrading selected packages never changes the firmware. Use the pfSense Package Manager for individual add-ons.

To try FreeBSD support, use the [disposable QEMU guest](scripts/freebsd/README.md).

### Package details

Search updates and installed packages by name or inventory description. On systems with several package managers, use the buttons next to the search field to show only one of them. Click a package for its description, version, homepage, license, size, and raw output where available. Details run on demand over SSH without sudo or an index refresh. Results are cached for 15 minutes. **Refresh** fetches them again.

See the [package lookup commands](SCRIPTS.md#package-details) to customize a **Package details** script. Built-in managers expect their original output format. Custom managers show plain text and can provide a `summary` capture group for inventory descriptions.

### deb-get

The dashboard tracks directly installed deb-get apps separately from APT. **Upgrade all** runs `deb-get upgrade --dg-only`, which can also upgrade APT and PPA apps installed by deb-get. To raise GitHub API limits, assign a **Secret** credential to `githubToken` (`DEBGET_TOKEN`).

**Treat sudo access to deb-get as root access.** Even `deb-get show` requires root, and deb-get executes app definitions as shell code. Review the [generated sudoers rules](SCRIPTS.md#sudoers-setup).

## Dashboard groups and upgrade priorities

The dashboard opens in **List view** so you can compare systems by column. Use the view switch beside the search field to choose **Grid view** for individual cards. **Edit mode** keeps the selected view. On desktop, click the arrow beside the app name to collapse the sidebar to icons. Your browser remembers both the view and the sidebar layout.

Use **Add System** to place a new system at the end of **Ungrouped**. To organize systems, clear the search field and select **Edit mode**. There, the plus button in a group's header adds a new system to the end of that group. Create groups, drag groups into place, or move systems within and between groups. The system pickers in schedules and notifications use the same display order. Upgrade priorities control execution order separately.

In **Edit mode**, use the pencil on a row or card to edit the system, including its package managers, scripts, and custom links. The arrow beside it opens the same menu as on the system page, with **Sudoers setup**, **Repository sources**, **Duplicate system**, and **Delete system**. A duplicate appears immediately after the original in the same group with the same upgrade priority.

Set **Upgrade priority** from `0` to `99` (default `1`) for each group, including **Ungrouped**, and for each system within its group. Lower numbers run first. Equal priorities run in parallel. Each group advances through its own system priorities independently. The next group priority waits for all groups at the current priority to finish.

A failed [pre- or post-upgrade script](#pre--and-post-upgrade-scripts) cancels later system priorities in that group.

**Upgrade** on the dashboard lists idle systems with pending updates, excluding hidden and read-only systems. **Dashboard search filters do not limit the selection.** Systems that are refreshing, queued, upgrading, rebooting, repairing package-manager issues, or running another maintenance operation are left out until that operation finishes.

The arrow beside **Upgrade** opens the same maintenance actions as on the system page, for several systems at once. Each opens a dialog to choose the systems:

- **Autoremove** removes unused packages from the selected systems at the same time.
- **Reboot** restarts the selected systems in the order of their group and system priorities, like **Upgrade**. Systems that need a reboot are marked.

During a bulk reboot, the next priority starts once the systems before it are back online. If one is not back after 10 minutes, later system priorities in its group are not rebooted, while other groups continue. This also holds between several bulk and scheduled reboots that run at once: a system waits while one with a different priority in its group restarts. Among systems with the same priority, jump hosts wait until the reboot command was sent to the systems behind them. If the dashboard runs on one of the systems, give that system the last priority: restarting the dashboard ends the run, and the remaining systems are not rebooted.

Autoremove ignores priorities. Neither Autoremove nor Reboot runs group scripts.

Use the **Preselect** switch in dashboard **Edit mode** to choose whether a system is checked by default in these dialogs. In the **Upgrade Systems** dialog, the system, group, and update checkboxes apply only to that run. Click a system to show its available updates, and uncheck the ones to leave out. If there are several package managers, buttons limit the upgrade to one of them, for the whole dialog or for a single system. Only the updates and systems listed then are upgraded. For systems with APT or DNF enabled, the **Full upgrade** button saves the system's default upgrade mode immediately, even if you later cancel the dialog. **Full upgrade all** turns it on for every such system in the dialog, or off if it is already on for all of them. The **Upgrade** dialog on a system page has the same **Full upgrade** button, which does not change the selected packages. These upgrades run the system's **Upgrade all** script in the chosen mode; a separate **Full upgrade** script only runs through the API and Telegram. Custom package managers without an **Upgrade all** script [upgrade by name](SCRIPTS.md#custom-package-managers) instead.

When you leave out an update, its package manager upgrades the remaining packages by name, using the same command as upgrading selected packages on the system page. The host's sudoers rules must allow that command. A package you left out can still be upgraded if one of the others depends on the new version.

The updates on a system page are preselected the same way, and its package manager buttons limit the upgrade as well. Its search only changes the list. Packages that APT keeps back start unchecked unless the system's default is a full upgrade; check one to install it by name. Any selection other than the preselected one is upgraded by name, so **Full upgrade** only applies to that run once the packages kept back are checked as well.

In **Edit mode**, turn on **Group badges** to see counts for up-to-date systems, available updates, reboot requirements, service restarts, lifecycle warnings, check issues, and unreachable systems. Turn on **Group controls** and click **Done** to show a **Refresh** button and an **Upgrade** button with its menu on each group. Both preferences are stored in the browser and are disabled by default. With the search field empty and Edit mode off, you can collapse groups individually or all at once without changing their order or upgrade priority.

The dashboard search also accepts status filters: `is:uptodate`, `is:updates`, `is:reboot`, `is:restart`, `is:os-warning`, `is:issues`, `is:unreachable`, `is:hidden`, `is:hostkey` (a host key that needs approval or has verification turned off), and `is:pkg-issue` (a package manager issue). Prefix a filter with `-` to exclude those systems. `host:<hostname>` shows the systems whose hostname or `hostname:port` matches exactly, ignoring case.

When only some of a system's package managers have been checked, for example because a schedule is limited to the others, a grey badge such as **snap not checked** names what is missing. Such a system does not count as up to date. On the system page, hover over the time next to **Available updates** to see when each package manager was last checked.

Hidden systems are left out of the dashboard and its counts, but a text or `host:` search finds them, and `is:hidden` lists them all. Edit mode shows them too, so they can be grouped, moved, and given an upgrade priority. Their rows and cards have a dashed border.

Click a status count to apply its filter or click it again to remove it. Choosing a different count replaces the current status filters. **Total Systems** clears all status filters while keeping text and `host:` terms. Hover over a count for a description. **Needs Reboot**, **Need Service Restart**, and **OS Warnings** appear when at least one system matches or the filter is active.

A banner above the systems shows how many systems in your most recent bulk upgrade have finished and how many failed.

## Read-only systems

Enable **Read-only system** to keep checks, inventory, repository views, and history while blocking changes through the dashboard, schedules, API, Telegram, and Home Assistant. Update schedules still refresh the system. Operations already running continue unless cancelled.

API tokens can enable this mode but cannot disable it. Blocked operations return HTTP `409` with `readOnly: true`.

## Scheduling and upgrade priorities

Create a five-field cron schedule under **Schedules**. Times use the process timezone (`TZ` in Docker). The minimum interval defaults to five minutes, configurable with `LUDASH_MIN_SCHEDULE_INTERVAL_MINUTES`.

- **Refresh** checks systems with stale results. Set cache duration to `0` to always refresh. Under **Package managers**, limit the schedule to **Selected package managers**, for example to check containers less often than system packages. The cache duration then only applies to those, and the results of the others stay until they are checked again. A schedule for **All package managers** still checks everything once any of them is stale, so limit each schedule if they should run at different intervals. An Update schedule always checks all of them.
- **Update** refreshes first, then upgrades systems with pending updates using [dashboard priorities](#dashboard-groups-and-upgrade-priorities) and [group scripts](#group-scripts). Systems already queued are skipped. If a bulk or scheduled reboot is restarting a system in one of their groups, the upgrades wait until it is back online. A schedule for **All systems** also upgrades hidden systems and those with **Preselect** turned off. Choose **Selected systems** to limit it. Under **Package managers**, limit the schedule to **Selected package managers** to leave the updates of all others, such as containers, for a manual upgrade. They are still checked and reported, and package managers added later are not upgraded until you select them.
- **Autoremove** removes unused packages on selected systems. Under **Package managers**, it can be limited to **Selected package managers**, for example to clean up Flatpak runtimes but not APT packages. Systems where there is nothing to run it with are skipped.
- **Reboot** restarts all selected systems unless **Only reboot if required** is enabled. That option refreshes first and skips dismissed warnings. Systems restart by [dashboard priorities](#dashboard-groups-and-upgrade-priorities), and each priority waits until the systems before it are back online, as for a bulk reboot from the dashboard. If a bulk upgrade or an Update schedule is still working on one of their groups, the reboots wait until it has finished with that group. A Reboot schedule that is due again before its last run has finished is skipped. An Update schedule that is still refreshing does not count yet: start the Reboot schedule a few minutes after it, or the reboots may come first.
- **Custom action** runs an [assigned action](#custom-actions) one system at a time.
- **Notification** sends pending digests for assigned channels.

## Notifications

There are two places to set up other services:

- **Notifications** decides which messages are sent, when, and to whom. Email, Gotify, ntfy, WxPusher, and webhooks only receive messages, so everything about them is there.
- **Settings > Integrations** has the connections that can also control the dashboard: the Telegram bot and MQTT. There is one of each. Notifications to them only choose a chat or a topic. The switch of each one turns all of it off and on again: while it is off, its notifications are not sent and it takes no commands, but everything stays set up. Updates that are still available are reported after you turn it on again; other events from that time are not.

Notification channels are configured from the **Notifications** page. Each channel can choose event types (`updates`, `unreachable`, `appUpdates`, and `rebootRequired`), system scope, immediate or scheduled delivery, and provider-specific settings. `rebootRequired` fires when a refresh first detects a pending reboot and includes the triggering packages when the host provides `/run/reboot-required.pkgs`; it can also be included in scheduled digests. New channels default to `updates` and `appUpdates`. Secrets such as SMTP passwords, app tokens, webhook credentials, and sensitive headers are encrypted at rest.

| Type | Best for | Notes |
| --- | --- | --- |
| `Email` | inbox alerts | SMTP with optional auth, a customizable subject prefix, Plain SMTP, STARTTLS, or implicit TLS. Prefer `NODE_EXTRA_CA_CERTS` for private CAs. |
| `Gotify` | self-hosted/mobile push | App token stored encrypted. |
| `MQTT` | automations, Node-RED | Publishes events to a topic. The broker is set up under **Settings > Integrations**. [Home Assistant](#home-assistant) needs no notification. |
| `ntfy` | lightweight push topics | Topic delivery with optional bearer token. |
| `Telegram` | chat alerts and optional [commands](#commands) | One bot for all notifications, set up under **Settings > Integrations**. Private chats only. |
| `Webhook` | custom integrations, chat ops, n8n, Node-RED, Discord | POST/PUT/PATCH, templates, query params, headers, auth, retries, timeout, and Discord preset. |
| `WxPusher` | personal push alerts | Generate a Simple Push Token (SPT) in WxPusher and enter it in **Notifications**. Each channel stores one encrypted token. Messages contain only the dashboard name and event categories. Check the dashboard for system and package details. |

For email channels, set **Email subject prefix** to a label such as `[LINUX-UPDATE]` to prepend it to every subject, including test emails and scheduled digests. Leave it blank to keep the original subjects.

### MQTT

An administrator sets up MQTT under **Settings > Integrations**, in three steps that build on each other:

1. **The connection** to one broker. `MQTT` notifications need nothing else, and only choose a topic.
2. **Publish systems** is optional. It publishes the state and updates of the systems you choose, for any app that can read the broker. Installing updates belongs here as well.
3. **Home Assistant** adds what is published to Home Assistant automatically. It can only be turned on together with **Publish systems**.

While **Publish systems** is off, the broker is only used to send `MQTT` notifications: the dashboard connects when there is one to send, and takes no commands.

Set `LUDASH_BASE_URL`, so that links and pictures work. Notification schedules do not affect any of this.

#### Publishing systems

Each system has retained topics below `ludash/channels/1/system_5/`, where `ludash` is the **Base topic** and `5` the ID of the system, which is in the address of its page (`/systems/5`):

- **`state`** is a summary of the pending updates. Its version stands for the set of pending updates, not for a package version.
- **`attributes`** include update counts, the package managers that were never checked (`unchecked_pkg_managers`), how the last check went (`last_check_status`: `success`, `warning`, `failed`, or `null`), reboot state, the number of services and other programs that need a restart (`services_needing_restart`), reachability, the active operation, host details, and the last installation started over MQTT (`last_install`).
- **`availability`** says whether the system is reachable, and `ludash/channels/1/status` whether the dashboard is connected.

**Publish the package list** adds the pending updates. **Publish connection details** adds the hostname, port, SSH user, jump host, and package manager settings, and is off by default. Everyone who can read the broker can see what is published.

Deleted systems are also removed from the broker, and so is everything when you turn publishing or MQTT off, change the broker, or remove the connection. If the old broker cannot be reached then, the dashboard tries again for 30 days.

#### Installing updates over MQTT

**Allow installing updates** is off by default. Any app on the broker can then start the normal upgrade of a published system, except for read-only ones. Home Assistant does it with a button; other apps send `install`, or your own **Install payload**, to the `command` topic, which is shown under the switch:

```bash
mosquitto_pub -h broker.example.com -u ops -P secret -t ludash/channels/1/system_5/command -m install
```

If an installation fails, `last_install` and the summary say so; the output stays in the dashboard. Send commands without the retain flag: those that the broker stored while the dashboard was not connected are removed and not run.

> [!WARNING]
> MQTT does not say who sent a command. Once installing updates is allowed, anyone who can publish to the broker can do it, so protect the broker with a login and access rules.

#### Home Assistant

With Home Assistant's MQTT integration on the same broker, turn on **Publish systems** and then **Home Assistant**. It gets one device with an update entity per published system, and optionally one for the dashboard itself, which cannot be installed from there. The release text of a system also says when its last check failed or had problems, and, without known updates, which package managers were never checked. All entities become unavailable when the dashboard stops or loses the broker. Turning it off removes them, but the systems stay published for other apps. The discovery prefix only matters if you changed it in Home Assistant.

#### Upgrading from a broker per notification

Earlier versions stored the broker and the Home Assistant setup in each `MQTT` notification. The first start of this version moves them to **Settings > Integrations**. Topics, entities, and automations stay the same:

- There is one broker now: the one with Home Assistant, or else the one of the first notification that is turned on. Notifications to another address, or with another login, are turned off and named in the log. Turn them on again to send them through the connection that was kept, or use a webhook instead.
- Notifications that were only there for Home Assistant are gone. The others keep publishing their events.
- Connection details are still published, because automations may use them. Turn that off if you do not need it.
- What Home Assistant showed is under **Publish systems** now, with the same systems, and installing updates stays allowed if it was.
- There is one Home Assistant setup now. If several notifications had one, only the first that is turned on, on the broker that is kept, stays; the entities of the others are removed. Add their systems under **Settings > Integrations** if they are missing.

Going back to an earlier version requires setting up MQTT in the notifications again, so [back up](#backup-and-restore) first if you may want to.

### Telegram

One bot serves the whole dashboard. An administrator sets it up once:

1. Create a bot with [@BotFather](https://t.me/BotFather).
2. Paste its token under **Settings > Integrations**.
3. Create a `Telegram` notification, click **Connect chat**, scan the code or open the link, and press **Start** in Telegram.
4. Confirm the account the dashboard shows, use **Send Test**, and save.

Notifications go to private chats. Connect links work once and expire after 10 minutes.

If a bot cannot be used, **Settings > Integrations** and the notification list show what to fix. The dashboard stops using a token that Telegram rejects until you save a working one. Other connection problems are retried automatically, with delays of up to 5 minutes. Use a separate bot for each dashboard instance: Telegram lets only one of them receive messages at a time.

#### Commands

Commands are off by default. Once an administrator turns on **Allow commands** under **Settings > Integrations**, every user can connect their own Telegram account under **Settings > Profile**, after confirming their password (and TOTP if enabled) or a recent SSO sign-in. The bot then answers with that user's access and in their language:

| Command | Description |
| --- | --- |
| `/menu` | Buttons for everything below |
| `/status` | Status of all systems |
| `/packages <system-id>` | Available updates of a system |
| `/refresh <system-id\|all>` | Check for updates |
| `/upgrade <system-id\|all>` | Install updates |
| `/fullupgrade <system-id\|all>` | Run a full upgrade |
| `/upgradepkg <system-id> <package>` | Upgrade one package |
| `/version`, `/help` | Dashboard version and list of commands |
| `/disconnect` | Disconnect this Telegram account |

- **Installing updates** takes an administrator account, **Allow installing updates** under **Settings > Integrations**, and the same switch on the connection in the profile. Each installation has to be confirmed in the chat within 5 minutes.
- Read-only users can only view the status and available updates. The menu and `/help` show what a connection may do.
- **Systems** limits a connection to some systems.
- **Pause unused connections** stops a connection when its user has not used the dashboard for the chosen time, 90 days by default. Signing in resumes it.
- Access follows the user: a disabled or deleted account loses it, and a changed role applies at once. Changing or resetting the password, or resetting MFA, disconnects the user's Telegram accounts. Administrators can also disconnect them under **Settings > Users**.
- Commands older than a minute, for example from while the dashboard was offline, are not run.

> [!WARNING]
> Anyone with access to a connected Telegram account can use these commands. Chats with bots are not end-to-end encrypted.

#### Upgrading from a bot per notification

Earlier versions stored the bot in each notification. The first start of this version moves it to **Settings > Integrations**, and notifications and commands go on working without any action:

- Chats that could send commands become connections of the user who had set them up, with the same systems and permissions, and are never paused for lack of use. Check them under **Settings > Profile**.
- If notifications used different bots, one of them becomes the dashboard's bot and the others keep their own. To switch such a notification, edit it and connect its chat again.

Going back to an earlier version requires entering the bot token in the notifications again, so [back up](#backup-and-restore) first if you may want to.

### Webhooks

Webhook channels support `POST`, `PUT`, and `PATCH`; custom or Discord presets; no auth, bearer auth, or basic auth; text, JSON template, or form bodies; query params; custom headers; timeout; retries; retry delay; and optional insecure TLS for trusted internal targets.

Templates use simple Mustache variable tags. Only dotted `event.*` paths are allowed; sections, loops, and other Mustache control tags are rejected. Common variables include `{{event.title}}`, `{{event.body}}`, `{{event.priority}}`, `{{event.sentAt}}`, `{{event.appName}}` (the configured branding name), totals under `{{event.totals.*}}`, text summaries, JSON payload helpers, and JSON-safe variants such as `{{event.titleJson}}` and `{{event.decoratedTitleJson}}`.

Webhook delivery defaults to a 10-second timeout, 2 retries, and a 30-second retry delay. URLs must be `http` or `https`, embedded URL credentials are rejected, cloud metadata endpoints are blocked, and reserved headers such as `Authorization`, `Host`, `Content-Length`, `Connection`, and `Cookie` cannot be set manually.

## Script Customization and Sudoers

Open **Scripts** to inspect SSH commands. Expand a row in List view or use Grid view to see every step. Search includes commands in collapsed rows. Copy a built-in script to edit it, then set it as the default or assign it in the **Scripts** tab when you edit a system.

Use a dedicated SSH account and review **Sudoers setup** for each system. Replace unresolved paths in **template only** previews. Enable only the exact commands you need. Package installation can run code as root. See the [sudoers guide](SCRIPTS.md#sudoers-setup) and [example package managers](examples/).

### Pre- and post-upgrade scripts

Run a script once before or after a system upgrade. Star it to make it the default or select **None** on a system to opt out. If a post-upgrade script is pending, check that the host has finished upgrading before retrying. See [failure handling and recovery](SCRIPTS.md#pre--and-post-upgrade-scripts).

### Group scripts

In dashboard **Edit mode**, open **Group scripts** to run a script before or after the group's batch. Choose a single host or each participating system. [Group scripts](SCRIPTS.md#group-scripts) apply to batch upgrades and update schedules.

### Custom actions

Create a **Custom action** script and assign it to systems. Run it from the menu next to **Reboot** or on a schedule. See [permissions and execution](SCRIPTS.md#custom-actions).

### Output rules

Classify a script result as success, warning, or failure using exit codes and output patterns. The first matching rule wins. Use **Try the rules** with sample output before saving. See [rule fields and examples](SCRIPTS.md#output-rules).

### Secret config entries

Assign a **Secret** credential per system and reference the configured environment variable in your script. Avoid printing secrets or passing them as command-line arguments. See [secret handling and sudo](SCRIPTS.md#secret-config-entries).

## Service Restarts

Enable **Detect services that need a restart** in a system's settings to find services still using replaced binaries or libraries. Detection is off by default. Each refresh checks memory mappings and associates processes with systemd, OpenRC, or OpenWrt (procd) services. Containers, user sessions, and changes to interpreted scripts are outside this scan.

Filter the dashboard with `is:restart`, open a system, and review the affected services and files. **Restart** restarts up to 50 services that are still running. If the follow-up scan fails, refresh before retrying. Changing the host, user, port, ProxyJump, or trusted host key invalidates the list, including for systems using a changed jump host.

The **Skip list** excludes potentially disruptive services such as networking, login sessions, container runtimes, and cluster managers from counts and preselection. Patterns accept `*` and `?` with an optional `.service` suffix. Processes outside services, such as virtual machines or manually started daemons, count too: each affected program counts as one unless its name is on the skip list. Restart those on the host. On Proxmox VE, for example, `kvm` stays flagged after a QEMU update until each virtual machine is stopped and started again or migrated; add `kvm` to the skip list to leave it out. On hosts with another init system, and for logins other than `root` on OpenWrt, processes cannot be matched to services, so all affected programs are counted this way. The system page also flags PID 1, which does not count.

The activity history shows the scan as a step of each check, and of each upgrade, autoremove, or repair, whose follow-up check runs it, next to the system info and package-manager detection those checks run. The scan is the **Service restart detection** script on the **Scripts** page; copy it to change how services are found, as described in [Service restart detection](SCRIPTS.md#service-restart-detection).

Non-root SSH users need the scan rule from **Sudoers setup**. Without it, each refresh can trigger a logged sudo refusal.

```sudoers
updater ALL=(root) NOPASSWD: /usr/bin/find /proc -mindepth 2 -maxdepth 2 -name maps -exec /bin/grep -HsF deleted {} + -o -path /proc/1/root -print
```

The scan requires `/bin/grep`. Restart rules are commented out by default. After a scan, uncomment only the exact rules for services you want the dashboard to restart.

```sudoers
# updater ALL=(root) NOPASSWD: /usr/bin/systemctl try-restart -- nginx.service
# updater ALL=(root) NOPASSWD: /usr/bin/systemctl try-restart -- *
```

Avoid the wildcard: it lets the account restart any running unit, such as `sshd` or networking, and so interrupt the host.

### needrestart

> [!WARNING]
> [needrestart](https://github.com/liske/needrestart) runs as root and has had local privilege escalation vulnerabilities. Enable it only on hosts with all current vendor security updates. Check vendor advisories, since a version number alone cannot confirm patch status.

Enable **Also ask needrestart** to include interpreted daemons such as Python or Perl services. Each refresh runs `/usr/sbin/needrestart -b -m a` in reporting mode. The same skip list applies. If the command fails, the dashboard keeps its own scan results. Run the command with sudo on the host to diagnose missing output.

A successful scan can also flag a reboot for a newer kernel of the running variant or updated CPU microcode. Containers skip both checks and virtual machines skip microcode. Dismissing a reboot warning hides it until the next boot.

Changing the SSH connection or a jump host disables the option. Duplicates start with it off. Hosts without systemd, OpenRC, or procd need a custom restart script to restart SysV services.

When the SSH user is not root, add this rule; **Sudoers setup** includes it as an active rule while the option is on:

```sudoers
updater ALL=(root) NOPASSWD: /usr/sbin/needrestart -b -m a
```

## Repository Sources

Choose **Repository sources** from the system's actions menu on the system page or in dashboard **Edit mode** to view the repository files for its active package managers. The files are read over SSH as the SSH user, without sudo, each time the modal is opened or refreshed.

| Manager | Files |
| ------- | ----- |
| APT | `/etc/apt/sources.list`, `/etc/apt/sources.list.d/*.list`, `/etc/apt/sources.list.d/*.sources` |
| DNF | `/etc/yum.repos.d/*.repo`, `/etc/distro.repos.d/*.repo`, `/usr/share/dnf5/repos.d/*.repo` (view only) |
| YUM | `/etc/yum.repos.d/*.repo` |
| Pacman | `/etc/pacman.conf`, `/etc/pacman.d/*mirrorlist` |
| pkg | `/etc/pkg/*.conf`, `/usr/local/etc/pkg/repos/*.conf` (view only) |
| APK | `/etc/apk/repositories`, `/etc/apk/repositories.d/*.list` |
| Flatpak | `/var/lib/flatpak/repo/config`, `/etc/flatpak/remotes.d/*.flatpakrepo` (view only; use `flatpak remote-*`) |

Credentials in URLs (`https://user:pass@...`) and `password`, `token`, or `secret` fields are masked before content leaves the server.

Editing is off by default. Turn on **Allow repository source editing** in the system settings to edit existing files of that system; while it is off, the modal links to the system settings. Read-only users and API tokens cannot edit or change the setting.

Review the diff before confirming. The dashboard rejects concurrent changes and records each save in the activity history. Root writes directly. Other SSH users need `sudoedit`.

Only existing UTF-8 files up to 64 KiB can be edited. Files with masked credentials, vendor files, and Flatpak remotes are view-only.

For restricted SSH users, each file needs an exact `sudoedit` rule. When editing is enabled, the **Sudoers setup** output lists one commented rule per file found on the host:

```sudoers
# updater ALL=(root) NOPASSWD: sudoedit /etc/apt/sources.list.d/debian.sources
```

Uncomment only the files you want to edit. Write access to repository sources is root-equivalent: a repository decides which packages the next upgrade installs, and package scripts run as root. Only add repositories you trust, and run **Check for updates** after an edit to confirm the package manager accepts the new configuration.

## SSH-Safe Maintenance

Upgrades, autoremove, and individual steps of upgrade scripts and custom actions run detached on the host. An **SSH-safe** badge identifies them in activity history. If the connection drops or the dashboard restarts, the remote command may still be running. Check the host before retrying. After reconnecting, an upgrade continues with the remaining package managers. If the dashboard cannot tell whether the interrupted command has ended, it starts nothing else and reports them as failed. Update checks and reboots are not detached.

The dashboard sends sudo passwords over live SSH stdin and never writes them to files or environment variables.

## Distribution Lifecycle Warnings

Refreshes compare `/etc/os-release` with a bundled catalog. **Settings > General** controls detection and the **EOL Warning Window** (default 180 days). Reduced support such as Debian LTS still counts as supported. Fully end-of-life systems cannot count as up to date. RHEL, Rocky Linux, and AlmaLinux warn before final EOL. Derivatives need their own matching distribution ID.

`pnpm run build` refreshes the catalog from [endoflife.date](https://endoflife.date/) with a local fallback. To supply your own data, follow the [catalog format](server/default-distro-lifecycle-catalog.json) and run `LUDASH_EOL_CATALOG_FILE=/path/to/catalog.json pnpm run build`. Direct changes to the generated catalog are overwritten.

## Debugging SSH Connection Failures

For container installs, set `LUDASH_LOG_LEVEL=debug` and inspect logs:

```bash
docker logs -f linux-update-dashboard
```

At `info`, logs include startup, configuration, warnings, and errors. `debug` adds attempt-scoped SSH diagnostics and routine scheduler refresh logs. Failed test-connection requests include a debug reference ID you can match against logs.

Logged SSH diagnostics are limited to safe metadata such as host, port, username, auth type, elapsed time, and filtered auth/debug events. Passwords, sudo passwords, private keys, passphrases, tokens, and raw SSH payloads are never logged. Avoid leaving debug logging enabled longer than needed.

If a login banner is sent by the SSH server, Test Connection shows it below the error. The banner is not written to the logs because it can contain one-time links. "Authentication did not complete" means the handshake succeeded but the server held the login open until the timeout. A common cause is [Tailscale SSH](https://tailscale.com/kb/1193/tailscale-ssh) with an ACL rule set to `"action": "check"`: it ignores the configured credentials and waits for a browser re-authentication that the dashboard cannot perform. Use `"action": "accept"` for the dashboard host, or disable Tailscale SSH on the target so its regular SSH server answers.

## Security

- API requests are limited to 1 MiB, except for 256 MiB backup uploads. The server rejects cross-origin browser mutations and marks sensitive responses `private, no-store`.
- Credentials, the Telegram bot token, MQTT broker passwords, and notification secrets are encrypted at rest with AES-256-GCM and per-entry random IVs/auth tags.
- Encryption keys can be raw base64 or passphrases derived via PBKDF2-SHA256 with 480k iterations and a per-instance salt.
- Sessions use HTTP-only, SameSite=Lax JWT cookies signed with HS256.
- State-changing API requests require a per-session CSRF token header.
- API inputs use strict type, format, and range validation.
- Auth endpoints are rate-limited: setup 3/min, login and WebAuthn verify 5/min, and failed bearer token attempts 20/min per IP.
- API tokens are hash-only, limited to chosen permissions, skip CSRF as stateless bearer requests, and are blocked from management endpoints. They can only configure SSH connections with the opt-in add or edit permission, and only with credentials that allow use by API.
- Password login uses timing-safe dummy-hash comparisons to reduce username enumeration risk.
- OIDC client secrets are encrypted at rest and can use private/self-signed CAs through `NODE_EXTRA_CA_CERTS`.
- Per-system mutexes and a semaphore-based SSH connection limit prevent conflicting or runaway SSH operations.

## Development

The React client lives in [client/](client/). The Node.js and Hono backend in [server/](server/) manages SSH connections and a SQLite database.

```bash
./run.sh dev    # hot reload, backend :3001, client :5173
./run.sh        # build and start production server on :3001
./run.sh test   # production server plus Docker test systems
```

Run the client and server separately or check your changes with pnpm.

```bash
pnpm run dev:server
pnpm run dev:client
pnpm test
pnpm run check
```

### Regenerating screenshots

**Use a disposable database.** The seed script clears tables in `LUDASH_DB_PATH` before loading demo data. Leave it unset to use the default `${TMPDIR:-/tmp}/ludash-screenshots/dashboard.db`.

Run `pnpm run screenshots` to refresh the README gallery. The script uses Chrome or Chromium and ports `3001` (backend), `5173` (frontend), and `9223` (Chrome). Set `CHROME_PATH` if the browser is outside your `PATH`. Set `LUDASH_SCREENSHOT_OUTPUT_DIR` to preview the images in another directory.

### Test Systems

`./run.sh test` stops running services, recreates the Docker SSH test systems, and starts the production build on port `3001`. See the [test systems guide](docker/test-systems/README.md) for credentials, ports, fixture resets, and integration tests.

## Translations

Translations live in `client/locales/`. Browser-language detection applies to the UI. Server-generated text such as notifications and scheduled messages uses the saved language setting; with **Browser default**, background server text falls back to English because no browser locale is available.

Contributions for corrections, more natural wording, and new languages are welcome. Keep the same keys as `client/locales/en.json`.

## Star History

[![Star History Chart](https://api.star-history.com/chart?repos=TheDuffman85/linux-update-dashboard&type=date&legend=top-left&sealed_token=_TF5KvLbI4wQCiSMtmakMuslJe18ZclYG1CFH7MmKRXntT6PIhAakxsw3f13aVeyokbsDm-evZRWm7cN7ihV_Zdq35XoCX3aggFUZ7tjUOqg_AufFZzMuQ)](https://www.star-history.com/?repos=TheDuffman85%2Flinux-update-dashboard&type=date&legend=top-left)

## Related Projects

[CrowdSec Web UI](https://github.com/TheDuffman85/crowdsec-web-ui) is a self-hosted dashboard for CrowdSec alerts, decisions, notifications, and metrics.
