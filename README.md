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

A self-hosted web app for managing Linux package updates across multiple servers. Connect over SSH, check for updates, and apply maintenance from one browser dashboard.

<div align="center">
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node.js-%235FA04E.svg?style=for-the-badge&logo=node.js&logoColor=white" alt="Node.js" /></a>
  <a href="https://pnpm.io/"><img src="https://img.shields.io/badge/pnpm-%23F69220.svg?style=for-the-badge&logo=pnpm&logoColor=white" alt="pnpm" /></a>
  <a href="https://hono.dev/"><img src="https://img.shields.io/badge/hono-%23E36002.svg?style=for-the-badge&logo=hono&logoColor=white" alt="Hono" /></a>
  <a href="https://react.dev/"><img src="https://img.shields.io/badge/react-%2320232a.svg?style=for-the-badge&logo=react&logoColor=%2361DAFB" alt="React" /></a>
  <a href="https://vite.dev/"><img src="https://img.shields.io/badge/vite-%23646CFF.svg?style=for-the-badge&logo=vite&logoColor=white" alt="Vite" /></a>
  <a href="https://tailwindcss.com/"><img src="https://img.shields.io/badge/tailwindcss-%2338B2AC.svg?style=for-the-badge&logo=tailwind-css&logoColor=white" alt="Tailwind CSS" /></a>
  <a href="https://orm.drizzle.team/"><img src="https://img.shields.io/badge/drizzle-%23C5F74F.svg?style=for-the-badge&logo=drizzle&logoColor=black" alt="Drizzle ORM" /></a>
  <a href="https://www.sqlite.org/"><img src="https://img.shields.io/badge/sqlite-%23003B57.svg?style=for-the-badge&logo=sqlite&logoColor=white" alt="SQLite" /></a>
  <a href="https://www.docker.com/"><img src="https://img.shields.io/badge/docker-%230db7ed.svg?style=for-the-badge&logo=docker&logoColor=white" alt="Docker" /></a>
</div>

## Features

- **Multi-distribution updates:** APT, DNF, YUM, Pacman, APK, Flatpak, Snap, deb-get, and custom package managers.
- **SSH credential vault:** reusable password, key, and OpenSSH certificate credentials encrypted at rest with AES-256-GCM.
- **Automatic discovery:** package managers, OS metadata, installed package inventory, system info, reboot state, [services that need a restart](#service-restarts), and distribution lifecycle status.
- **Package details:** one-line package descriptions in the update and installed-package lists, and a details view per package (description, homepage, license, size) read live from the host without sudo. See [Package details](#package-details).
- **Repository sources:** view each system's APT, DNF/YUM, Pacman, APK, and Flatpak repository files with credentials masked, and optionally edit them through `sudoedit` with a diff review and activity history.
- **Granular maintenance:** refresh, upgrade all, priority-based Upgrade All batches, selected-package upgrades, full upgrades, autoremove, cancellation, service restarts, remote reboot, and [custom actions](#custom-actions) of your own in the system menu.
- **Dashboard organization:** add and edit systems right from the dashboard, create collapsible groups, arrange systems for a clear fleet overview, display per-group health badges, and set explicit Upgrade All priorities.
- **Per-system controls:** [read-only systems](#read-only-systems) that are only checked, hidden systems, system duplication, default Upgrade All preselection, package-manager toggles/config, kept-back and pinned package auto-hide, script overrides, ProxyJump, and host-key trust approval.
- **Script customization:** inspect built-in SSH command scripts, copy them into editable custom scripts, define parser settings, import/export custom package managers, assign overrides per system, run pre- and post-upgrade scripts around upgrades, and add custom actions to the system menu, on all systems or selected ones.
- **Scheduling:** cron-based refresh, update, autoremove, reboot (optionally only when required), custom action, and notification schedules with scoped systems, cache rules, priority-based Upgrade All waves, and schedule run history.
- **Notifications:** Email/SMTP, Gotify, MQTT, ntfy.sh, Telegram, and Webhook channels with event filters, system scope, immediate or scheduled delivery, test sends, and encrypted secrets.
- **Home Assistant MQTT:** app and per-system update entities with discovery, retained state/attributes, rich metadata, images, and optional install commands.
- **Authentication:** password login with optional TOTP, passkeys/WebAuthn, OpenID Connect SSO, local users with admin or read-only roles, and API tokens with per-token permissions for external integrations.
- **Localized UI:** Arabic, English, German, French, Hindi, Japanese, Portuguese, Spanish, Russian, and Chinese with browser-language detection.
- **Branding:** replace the application name, light and dark mode logos, and colors shown in the sidebar, browser tab, sign-in page, and authenticator apps from **Settings > Branding**. Accent color and neutral tone can be set separately for light and dark mode, with a live preview and a low-contrast warning.
- **Operator-friendly UI:** light, dark, or system-following theme, activity history, real-time command output, dashboard status summaries with `is:` search filters, quick links from the dashboard to a system's updates, packages, and activity, [custom links](#custom-links) from each system to your other tools, [links to systems by hostname](#linking-to-systems), version/build info, and Docker-ready production packaging.

## Screenshots

<p>
  <a href="screenshots/1.png"><img src="screenshots/1.png" alt="Dashboard" width="48%"></a>
  <a href="screenshots/3.png"><img src="screenshots/3.png" alt="Dashboard Edit mode with system actions, priorities, and a hidden system" width="48%"></a>
</p>
<p>
  <a href="screenshots/14.png"><img src="screenshots/14.png" alt="Dashboard groups with status badges and group upgrades" width="48%"></a>
  <a href="screenshots/12.png"><img src="screenshots/12.png" alt="Upgrade All Systems" width="48%"></a>
</p>
<p>
  <a href="screenshots/2.png"><img src="screenshots/2.png" alt="System Detail" width="48%"></a>
  <a href="screenshots/4.png"><img src="screenshots/4.png" alt="Edit System" width="48%"></a>
</p>
<p>
  <a href="screenshots/13.png"><img src="screenshots/13.png" alt="Sudoers Setup" width="48%"></a>
  <a href="screenshots/11.png"><img src="screenshots/11.png" alt="Scripts" width="48%"></a>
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
  <a href="screenshots/9.png"><img src="screenshots/9.png" alt="Settings" width="48%"></a>
  <a href="screenshots/15.png"><img src="screenshots/15.png" alt="API tokens with permissions" width="48%"></a>
</p>
<p>
  <a href="screenshots/10.png"><img src="screenshots/10.png" alt="Schedules" width="48%"></a>
</p>

> [!CAUTION]
> **Use on trusted networks only.** Do not expose Linux Update Dashboard directly to the internet. For remote access, put it behind TLS, a hardened reverse proxy, authentication, and network-level controls such as VPN or firewall rules.

> [!IMPORTANT]
> **HTTPS is recommended.** Plain HTTP works for basic local dashboard use, but browsers restrict secure-context features such as passkeys/WebAuthn and clipboard actions. Behind a reverse proxy, set `LUDASH_BASE_URL` to the public `https://...` URL and enable `LUDASH_TRUST_PROXY=true`.

## Quick Start

Prerequisites:

- Node.js 24.24.0 LTS
- pnpm 12.28.0 through Corepack or global install
- SSH access to at least one Linux server

```bash
git clone https://github.com/TheDuffman85/linux-update-dashboard.git
cd linux-update-dashboard

corepack enable
corepack prepare pnpm@12.28.0 --activate
pnpm install

export LUDASH_ENCRYPTION_KEY=$(openssl rand -base64 32)
pnpm run dev
```

The Vite frontend runs on `http://localhost:5173` and proxies API calls to the backend on port `3001`. The first visit guides you through creating the admin account.

Production from source:

```bash
pnpm run build
NODE_ENV=production pnpm run start
```

The production server serves the API and built frontend on port `3001`.

## Docker

Generate an encryption key once and persist it. Changing `LUDASH_ENCRYPTION_KEY` later makes existing encrypted credentials unreadable.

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

Set `LUDASH_BASE_URL` to the URL users and integrations actually use. Behind a reverse proxy, set the public HTTPS URL and add `LUDASH_TRUST_PROXY=true`.

The dashboard itself does not run as root: the image only starts as root to prepare the data directory, see [Running without root](#running-without-root). For Kubernetes or hardened hosts that do not allow containers to start as root, use the [rootless image](#rootless-image) (`latest-rootless`).

The API applies a Content Security Policy, limits request bodies to 1 MiB (256 MiB for backup uploads), rejects cross-origin browser mutations, and returns sensitive API responses with `private, no-store`. Command-line clients that do not send browser `Origin` or `Sec-Fetch-Site` headers remain supported. Configure HSTS at the TLS-terminating proxy when appropriate; the application does not set it itself.

### Docker Compose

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

Docker Secrets are supported by setting `LUDASH_ENCRYPTION_KEY_FILE` instead of `LUDASH_ENCRYPTION_KEY`:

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
      - LUDASH_ENCRYPTION_KEY_FILE=/run/secrets/ludash_encryption_key
      - LUDASH_DB_PATH=/data/dashboard.db
      - LUDASH_BASE_URL=http://localhost:3001
      - NODE_ENV=production
    secrets:
      - ludash_encryption_key

secrets:
  ludash_encryption_key:
    file: ./secrets/ludash_encryption_key.txt

volumes:
  dashboard_data:
```

Create the secret before starting:

```bash
mkdir -p ./secrets
openssl rand -base64 32 > ./secrets/ludash_encryption_key.txt
docker compose up -d
```

For plain `docker run`, mount the secret file read-only and set `LUDASH_ENCRYPTION_KEY_FILE=/run/secrets/ludash_encryption_key`.

The repository also includes [`docker/docker-compose.yml`](docker/docker-compose.yml) for local image builds:

```bash
cd docker
export LUDASH_ENCRYPTION_KEY=$(openssl rand -base64 32)
export LUDASH_BASE_URL=http://localhost:3001
export TZ=Europe/Berlin
docker compose up -d
```

The image includes a health check for `GET /api/health`; loopback requests do not require auth, external requests do. The app returns `{"status":"ok"}` when healthy.

### Running without root

The dashboard never runs as root. The regular image starts as root only to prepare the data directory: it gives the database directory (`/data`) to the unprivileged `node` user (`1000:1000`) and then runs the dashboard as that user with `gosu`. Only entries that do not already belong to `node` are changed, so a new bind mount or the data of an earlier version, which ran the dashboard as root, works without preparation, and later starts are fast. On a bind mount, the files therefore belong to uid `1000` on the host.

If `node` could not run the dashboard, the container stops at startup with a message that says how to fix it:

- **`cap_drop: ALL`:** switching users needs the `SETUID` and `SETGID` capabilities, and giving the data to `node` needs `CHOWN`. Add them back, or use the [rootless image](#rootless-image), which needs none:

  ```yaml
  cap_drop: [ALL]
  cap_add: [CHOWN, SETUID, SETGID]
  ```

- **Data `node` cannot use:** for example on a read-only mount or NFS with `root_squash`, where the container cannot change the ownership. Give it to `1000:1000` on the host.
- **Secret files:** a `*_FILE` secret or `NODE_EXTRA_CA_CERTS` that only root can read. Make it readable for `node`, for example with mode `0444`.
- **Privileged port:** `LUDASH_PORT` below 1024 with host networking. Use a higher port, or keep the default and publish it with `-p 80:3001`.
- **System directory:** `LUDASH_DB_PATH` directly in a shared directory such as `/`, `/tmp`, or `/var/lib`, or anywhere below `/usr` or `/etc`. Use a directory of its own, such as `/data` or `/var/lib/ludash`.

Going back to an earlier version works without changes, because root can still use the files. Commands run with `docker exec` still run as root; files they create in the data directory, such as backups, are given to `node` at the next start. With `cap_drop: ALL`, root cannot read the data inside the container, so run commands as `node` instead, for example `docker exec -it -u node linux-update-dashboard node dist/server/cli.js backup`.

### Rootless image

Each release is also published as a rootless image that starts as `node` (`1000:1000`), does not contain `gosu`, never changes file ownership, and needs no added capabilities. It meets the Kubernetes Pod Security Standards **restricted** profile. Both images contain the same application.

| Image | Tags |
| --- | --- |
| Regular | `latest`, `<version>`, `dev` |
| Rootless | `latest-rootless`, `<version>-rootless`, `dev-rootless` |

A new named volume needs no preparation. A bind-mounted directory must belong to `1000:1000` before the first start; otherwise Docker creates it as root, and the container exits with `/data is not writable by user 1000:1000`:

```bash
mkdir -p ./data && sudo chown 1000:1000 ./data
```

**Switching from the regular image:** the regular image has already given the data to `1000:1000`, so nothing needs to change. Data of a version before, which ran the dashboard as root, must be given to `1000:1000` once, with the container stopped:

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
| `LUDASH_EOL_CATALOG_FILE` | No | - | Custom distribution lifecycle catalog used by `pnpm run generate:eol` and `pnpm run build`. |
| `NODE_EXTRA_CA_CERTS` | No | - | Additional PEM CA bundle for outbound TLS targets such as OIDC, SMTP, Gotify, ntfy, or webhooks. |
| `NODE_ENV` | No | - | Set to `production` to serve the built SPA from the backend. |

For secret-backed settings, do not set both `VAR` and `VAR_FILE`; startup fails with a configuration error when both are present for the same setting.

### Authentication settings from the environment

OIDC and password login are normally configured under **Settings**. Each of the following variables pins one setting from the deployment instead. A pinned setting overrides the saved value, is locked in Settings with a note naming the variable, and is never written to the database. Removing the variable and restarting restores the last value saved in Settings. Unset or empty variables leave the setting managed in Settings, and invalid values stop startup with a configuration error.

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

Password login only stays disabled, whether from the environment or from Settings, while OIDC is configured (issuer and client ID) or an enabled administrator has a passkey. Otherwise it stays enabled, a warning is logged, and Settings shows a notice. If the identity provider becomes unreachable while password login is disabled, set `LUDASH_PASSWORD_LOGIN_ENABLED=true` and restart to sign in with a password again; password hashes are kept while password login is disabled.

## Authentication and API

Linux Update Dashboard supports password login, TOTP authenticator codes, passkeys, OpenID Connect SSO, and API tokens. Passwords use bcrypt, TOTP secrets are encrypted at rest, sessions are HTTP-only JWT cookies with rolling refresh, and password login cannot be disabled unless an administrator has a passkey or SSO is configured, to prevent lockout. OIDC and password login can also be pinned from the deployment; see [Authentication settings from the environment](#authentication-settings-from-the-environment).

TOTP can be enabled from **Settings > Profile** after signing in with the account password. Once enabled, password sign-ins require a current authenticator app code.

For OIDC, configure the provider callback URL as `{LUDASH_BASE_URL}/api/auth/oidc/callback`. Set `LUDASH_BASE_URL` before configuring OIDC so callback and origin validation match the public URL.

If the provider cannot be reached at startup or when saving the settings, the dashboard still runs with local sign-in, retries every minute, and turns SSO on without a restart once the provider responds.

OIDC settings also control the requested scopes (must include `openid`), the claim that carries group membership (default `groups`, read from the ID token and the UserInfo endpoint), and which groups get admin or read-only access. Admin groups take precedence over read-only groups. Users that match no configured group are denied by default; you can instead grant them admin or read-only access. Installations that already used OIDC before group mapping existed keep granting admin access to unmatched users, so existing SSO accounts are not locked out after upgrading. Role changes apply on the next SSO sign-in, and OIDC sessions expire after one day.

With **Sign out of the identity provider on logout** enabled under Settings → Authentication → OIDC (SSO), or `LUDASH_OIDC_END_SESSION=true`, logging out of the dashboard also ends the SSO user's session at the identity provider (OpenID Connect RP-initiated logout), so the next SSO sign-in asks for credentials again. It is off by default because the provider may reject the redirect until the post-logout redirect URI is registered; installations that already used OIDC when upgrading keep it on. This requires the provider to advertise an `end_session_endpoint`; register `{LUDASH_BASE_URL}/login` as a post-logout redirect URI with your provider. Leave it off to only clear the dashboard session.

To end dashboard sessions when a user signs out at the identity provider, enable **End sessions when signing out at the identity provider** (or `LUDASH_OIDC_BACKCHANNEL_LOGOUT=true`) and register `{LUDASH_BASE_URL}/api/auth/oidc/backchannel-logout` as the back-channel logout URI with your provider (OpenID Connect Back-Channel Logout). While the setting is off, logout notifications are rejected. The provider must be able to reach the dashboard directly, and logout tokens must be signed with a key from the provider's JWKS or, for HMAC tokens, with the client secret. A logout token with a session ID (`sid`) ends only the sessions from that provider sign-in, even when it also names the user (`sub`); if it names the user, it also ends that user's sessions that carry no `sid`, such as sessions from before the upgrade. Without `sid`, it ends all dashboard sessions of the named user. Repeated notifications with the same issuer and token ID (`jti`) are acknowledged without ending later sign-ins.

With **Sign in with SSO automatically** enabled (or `LUDASH_OIDC_AUTO_LOGIN=true`), the login page redirects straight to the identity provider. It only applies while OIDC is configured and password login is disabled; otherwise the setting stays inactive, Settings shows a notice, and the server logs why. After a logout, or when an SSO sign-in was denied, the login page is shown instead of redirecting, so users are not signed straight back in. Open `{LUDASH_BASE_URL}/login?local=1` to reach the login page anyway, for example to sign in with a passkey.

Read-only users can view the dashboard, systems, available updates, and activity history, but cannot run checks, upgrades, or reboots, change systems, or open credentials, schedules, notifications, or scripts. In Settings they only see **Profile**. API tokens owned by a read-only user can only read, whatever their permissions.

API tokens are for external integrations such as [gethomepage](https://gethomepage.dev/) widgets, scripts, monitoring, and Telegram command automation. Every token can read and gets write access only from the permissions you choose: checking for updates, applying updates, organizing systems, removing systems, adding systems, and editing systems. Tokens expire after 30/60/90/365 days or never, are stored as SHA-256 hashes, are limited to 25 per user, and cannot access management endpoints.

Existing tokens are migrated automatically: read-only tokens keep read access only, and read/write tokens get every permission except adding and editing systems. After this migration, the database no longer works with older versions of the app, so back it up before upgrading if you might roll back.

A token that can add or edit systems chooses which host a stored credential connects to, so stored passwords are sent to that host; protect it like an administrator password. See [Token permissions](API.md#token-permissions) for the details and how to add a system through the API.

```bash
curl -H "Authorization: Bearer ludash_..." http://localhost:3001/api/dashboard/stats
```

The endpoint catalog lives in [API.md](API.md).

### Linking to systems

Each system's page lives at `{LUDASH_BASE_URL}/systems/<id>`. To link to systems from another tool, such as a monitoring dashboard or a wiki, without looking up their IDs, open the dashboard with one of these parameters:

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

Hostnames are not unique: the same host can be added several times, for example with different users for APT and Flatpak. Such links therefore open the filtered dashboard rather than picking one system. Hidden systems are matched too. If both `host` and `search` are given, `host` is used. The search field is kept in the address as `search`, so the current search can be bookmarked or shared; editing it removes `host` and `redirect`.

Links to `{LUDASH_BASE_URL}/systems`, where the former Systems page lived, open the dashboard with the same parameters. That page searched for `search` as plain text, so terms in it that the dashboard would read as filters are quoted on the way.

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

- **On every system:** star the link on the **Custom links** page. It is then offered on all systems, including ones you add later.
- **On one system:** open the menu of the edit button, on the system page or on a dashboard card in edit mode, choose **Custom links**, and tick the links. Starred links are always ticked there: a link on all systems cannot be left out of one.

The links button next to the edit button on the system page, and next to the activity shortcut on each dashboard row or card, lists a system's links, each opening in a new tab. Drag the links on the **Custom links** page to change the order they are listed in. To give one system its own order, drag them in its **Custom links** dialog instead. Links added later go at the end, and **Use default order** there makes the system follow the page again. It is left out when the system offers none. Read-only users see and open the links but cannot change them. A duplicated system gets the same links as its source. API tokens cannot manage links; with the `systems:edit` permission they can choose a system's links.

Custom links are on by default. To turn them off, clear **Custom links** under **Settings > General > Features**. This hides the links buttons, the **Custom links** menu item, and the **Custom links** page. Your links and each system's choices are kept, and they come back when you turn the feature on again.

### Users and Profile

Under **Settings > Users**, administrators create local users with the admin or read-only role, change roles, disable and re-enable accounts, reset passwords, reset TOTP and passkeys, and delete users. A new or reset password can require a change at the next password sign-in; until then the user only sees a change-password page. Disabling, resetting, and deleting end the user's sessions, and a disabled user's API tokens stop working. User management changes are written to the server log.

OIDC users are listed after their first sign-in. Their role comes from the identity provider on every sign-in, so they can only be deleted here; they are created again at their next SSO sign-in.

Accounts with a linked SSO identity are shown as **Local + SSO** with both roles. They are managed like local accounts, and **Remove SSO link** removes the identity without touching the local sign-in.

### Linking local and SSO sign-in

A local account can also sign in with one SSO identity, so a single account has both sign-in methods and local sign-in stays available during an identity provider outage. The strictest setup is still a separate emergency account that is not linked to anything; linking is for when you want one account per person.

**To link an account**, sign in with your password or a passkey and open **Settings → Profile → Single sign-on → Link SSO identity**. After you sign in at the identity provider, the dashboard shows the identity it received and asks for your password and, if enabled, your authenticator code. Identities are matched by issuer and subject (`iss` + `sub`), never by username or email. An identity the group settings deny cannot be linked.

If the identity already has a separate SSO account, such as `admin#oidc-1a2b3c4d5e6f`, confirming the link merges it into the local account and removes it. Its API tokens move over and keep working with the same access. Its display preferences are dropped in favor of the local account's. A disabled SSO account is not merged; delete it first if that person should have access again.

**What each sign-in method can do on a linked account:**

- Password and passkey sessions use the local role set under **Settings → Users**. Nothing from the identity provider changes it, ends those sessions, or blocks that sign-in. A local username is never renamed.
- SSO sessions use the role from the identity provider, last updated at SSO sign-in. A denied identity loses SSO access only. SSO sessions cannot change the password, TOTP, passkeys or the link, and only see API tokens created through SSO. Those tokens, marked **SSO role**, are limited by the SSO role instead of the local role.
- Disabling or deleting the account applies to both sign-in methods. So do local credential changes and resets, which end all of the account's sessions.
- Last-administrator checks count either role, but the SSO role only while its provider is still the configured one. Unlinking is refused when the account's SSO role is the last administrator access.

**Removing someone from the identity provider does not remove their local password.** The dashboard cannot detect this until they try to use SSO, so also disable their account under **Settings → Users**.

**To unlink an account**, use the same section with your password and authenticator code, or **Remove SSO link** as another administrator. This ends the account's sessions, and the next SSO sign-in creates a separate account again. API tokens created through SSO stay valid but follow the local role, and they lose write access if either role was read-only. If the identity provider's issuer changes, existing links stop working; local sign-in keeps working, and each account has to be unlinked and linked again.

**Linking existing accounts by username** (**Settings → Authentication → OIDC (SSO)**, or `LUDASH_OIDC_AUTO_LINK_USERNAME=true`) is off by default and meant for migrations. While it is on, an allowed SSO sign-in links automatically to an enabled local account with exactly the same `preferred_username`, and merges any separate SSO account of that identity, without asking for the local password. Accounts already linked, accounts created while the setting is on, and accounts that were unlinked are left out. These links are logged as warnings and marked **Linked by username (unverified)**.

Usernames from a provider can change and are not proof of ownership, so only turn this on when your provider controls them, and turn it off after migrating. Anyone who gets a matching username at the provider is linked to that account, although they only get their SSO role and none of its local credentials or tokens. Such a mix-up keeps the real owner's identity out until an administrator removes the link.

To prevent lockouts, administrators cannot change, disable, or delete their own account there, at least one enabled administrator must remain, and while passkeys are the only sign-in method an enabled administrator must keep a passkey. If you are locked out anyway, see [Recovering access](#recovering-access).

**Settings > Profile** is available to every user: language, time format, theme, password, TOTP, passkeys, and the SSO link. Language and time format apply only to your own account; the values under **General** are the defaults for users who have not chosen their own, and the language there is also used for notifications.

In **Settings > Profile > Preferences**, choose **Follow system theme**, **Light theme**, or **Dark theme** and click **Save**. Your choice follows your account across devices. Until you save a theme, the dashboard uses your previous browser choice or follows the operating system by default.

### Recovering access

If the only administrator forgot their password or lost their authenticator or passkey, reset the account from a shell on the host. Anyone who can run this already has full access to the container, so it adds nothing reachable over the web:

```bash
docker exec -it linux-update-dashboard node dist/server/cli.js list-users
docker exec -it linux-update-dashboard node dist/server/cli.js reset-password admin
```

`reset-password` prints a temporary password that must be changed at the next sign-in and ends the account's sessions, like a reset under **Settings > Users**. The dashboard can keep running. Options:

- `--reset-mfa` also removes the account's TOTP and passkeys.
- `--enable-password-login` turns password login back on if it was turned off in Settings, for example when the passkey or the identity provider that replaced it is no longer available. If `LUDASH_PASSWORD_LOGIN_ENABLED` sets it, change that variable instead.

SSO-only accounts and disabled accounts cannot be reset this way. Without Docker, run `node dist/server/cli.js` from the installation directory with the dashboard's environment variables (at least `LUDASH_DB_PATH` and `LUDASH_ENCRYPTION_KEY`), or `pnpm run cli <command>` during development, for example `pnpm run cli reset-password admin --reset-mfa`.

### Backup and restore

**Settings > Backup** downloads a backup of the whole dashboard: systems, groups, credentials, schedules, notifications, scripts, accounts, and settings. It is taken safely while the dashboard runs and encrypted with a password you choose, which is asked for to restore it. **Keep the password safe**: without it, a backup cannot be restored. A backup does not depend on `LUDASH_ENCRYPTION_KEY`, so it can also move the data to another instance. Only administrators can back up or restore.

To take backups on a schedule, run the `backup` command, for example from cron on the host. It writes to a `backups` folder next to the database (`/data/backups` in Docker), or to the file given with `--output`. The password is read from the file given with `--password-file`, from `LUDASH_BACKUP_PASSWORD`, or asked for:

```bash
docker exec -it linux-update-dashboard node dist/server/cli.js backup
```

To restore, choose the backup under **Settings > Backup** and enter its password. You then choose what to restore: systems (with their groups, credentials, custom links, and update history), schedules, notifications, scripts, user accounts, and settings. Each part you choose replaces the same part of the dashboard, and the others are kept. Schedules and notifications restored without the systems are linked to the current systems with the same name, address, and port. Restoring the accounts signs everyone out.

The restore happens the next time the dashboard starts, for example after `docker restart linux-update-dashboard`, and can be canceled until then. **Restart and restore now** does it right away instead: the dashboard stops its background work, restores the backup, and starts again without the container restarting, while the page waits and reloads. Anything changed since the backup in the restored parts is lost, and checks or upgrades in progress are interrupted. If it fails, the current data is kept and the backup is set aside in a `restore-failed-<time>` folder.

Backups too large to upload can be restored from the command line with the dashboard stopped, using the same volume. Without `--only`, everything is restored:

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
| APK | Alpine Linux |
| Flatpak | Any cross-distribution host |
| Snap | Any cross-distribution host |
| [deb-get](https://github.com/wimpysworld/deb-get) | Debian and Ubuntu hosts with deb-get installed |
| Custom | User-defined scripts and parser rules |

Managers are detected over SSH when testing a connection or running the first check. Detected managers are enabled by default and can be toggled per system. Changing a detection script or a package manager's configuration defaults schedules detection at the next update check. To check immediately, open the system's **Package managers** dialog, select **Detect again**, review the managers found or removed, and select **Save**. Detection uses the settings in the dialog, including edits you are previewing. A configured manager that disappears stays visible as **Not detected**, so you can correct its settings or change its detector under **Scripts**. If it is gone for good, select **Remove** on it in **Package managers** and save: its settings, secret assignments and script choices are dropped. **Remove** under **Scripts** sets only its script choices back to Standard. Security updates are identified where the package manager exposes enough information.

Per-system manager settings, under **Package managers** in the system's actions menu, include APT `upgrade` vs `full-upgrade` and kept-back auto-hide, DNF `upgrade` vs `distro-sync`, optional metadata refresh skips for DNF/Pacman/APK/Flatpak, and opt-in DNF/YUM automation for GPG-key and EULA prompts. Packages pinned or held on the host are marked as kept back instead of being reported as normal updates: APK `/etc/apk/world` constraints (including packages those constraints hold back), Pacman `IgnorePkg`/`IgnoreGroup`, Flatpak masks in the system installation, Snap `refresh --hold`, and `apt-mark hold` on deb-get apps. By default these updates move to the system's hidden-updates list, so they do not count as pending; each manager has a setting to keep them in the normal list instead. They return to the normal list once the pin is removed. Pinned packages cannot be selected for individual upgrades, because that would override the pin or do nothing.

APK checks read `/etc/apk/world` independently of `apk upgrade --simulate`. Exact `name=version` pins matching the installed version remain detectable if simulation fails. Other constraints and dependency-based holds require a successful simulation. Failed simulation or world-file reads appear as warnings in live output and check history while available results are retained. Custom APK check scripts need the built-in **Reading pinned versions** step to use the exact-pin fallback.

Flatpak, Snap, and deb-get checks also warn if mask or hold lookups fail. Available updates are still reported, but pin detection is incomplete until the lookup succeeds; partial output from a failed lookup is discarded. The underlying error is retained in the check output. Existing custom script copies need the updated built-in lookup commands to report these warnings.

While a simulation or lookup is failing, packages that the last successful check found pinned stay marked as kept back, even after a cache refresh. They stay hidden if auto-hide is on, and they cannot be upgraded individually. Pins added or removed in the meantime are picked up once detection succeeds again.

### Package details

The update and installed-package lists show a one-line description under each package name, and the search fields match it. The descriptions come from the installed-package inventory that every check collects, so they need no extra SSH command. Click a package name to open its details: summary, full description, homepage, license, maintainer, version, and size, plus the raw command output.

| Manager | Inventory description | Details lookup |
| --- | --- | --- |
| APT | `${binary:Summary}` from `dpkg-query` | `apt-cache show --no-all-versions`, falling back to `dpkg-query -s` |
| deb-get | `${binary:Summary}` from `dpkg-query` | `dpkg-query -s` |
| DNF / YUM | `%{SUMMARY}` from `rpm -qa` | `rpm -qi` for installed packages, otherwise `dnf -C info` / `yum -C info` |
| Pacman | `Description` from `pacman -Qi` | `pacman -Qi`, falling back to `pacman -Si` |
| APK | — | `apk info -d -w -s` |
| Flatpak | `description` column of `flatpak list` | `flatpak info` |
| Snap | — | `snap info` |
| Custom | optional `summary` regex group | the manager's **Package details** script, if it has one |

The details lookup runs only when you open it, as the SSH user, and never through sudo, so it needs no sudoers rule and never asks for a password. It only reads local package databases and cached repository metadata; it never refreshes indexes. Results are cached for 15 minutes, in the dashboard and in the browser, and cleared after any operation on the system (such as a check or an upgrade) or when a system's connection settings or a credential change; **Refresh** in the details view reads the host again. deb-get uses `dpkg-query` because `deb-get show` needs root.

The lookups are the read-only built-in **Package details** scripts on the Scripts page. Copy one to change the command for a built-in manager, or add a **Package details** script to a custom package manager to give it a details view. `{{package}}` and `{{quotedPackage}}` hold the package that was clicked. For built-in managers, the dashboard still reads the fields from the output of an edited script, so it must print the same format. A custom manager's output is shown as text. A custom script also receives the manager's [secret config entries](#secret-config-entries); built-in lookups do not. A Package details script that uses `{{sudo:COMMAND}}`, `sudo`, `doas`, `pkexec`, or `run0` is rejected when it is saved.

### deb-get

deb-get installs apps that publish `.deb` files on GitHub, GitLab, or a website but have no APT repository, such as Obsidian or draw.io. The dashboard manages the apps that deb-get installed itself (methods `direct`, `github`, `gitlab`, and `website` in `/etc/deb-get/installed`). Apps that deb-get set up from an APT repository or PPA stay with APT.

- **Check:** runs the read-only `deb-get show <app>` for each app and compares versions with `dpkg --compare-versions`. It does not run `deb-get update`, because that also runs `apt-get update` and re-checks every app deb-get knows about in the background, which uses up GitHub API limits.
- **Upgrade all:** `deb-get upgrade --dg-only`. deb-get also upgrades the apt and ppa apps it installed in this step.
- **Upgrade selected:** `deb-get install <app...>`.
- **No duplicates:** deb-get installs its apps through dpkg. While deb-get is enabled, its apps are removed from the APT inventory and from APT updates.
- **GitHub token:** assign a **Secret** credential to the built-in `githubToken` entry. deb-get receives it as `DEBGET_TOKEN`, which raises the GitHub API rate limit. Without it, GitHub-hosted apps can fail to report a published version, and the check output names them. See [Secret config entries](#secret-config-entries).

deb-get needs root for every action, including `show`. The generated sudoers file therefore has an exact `deb-get upgrade --dg-only` rule, an active `deb-get show *` rule (see the read-only lookups below), a commented `deb-get install *` rule for selected upgrades, and `env_keep` for `DEBGET_TOKEN`. Any sudo access to deb-get is effectively root: deb-get runs its app definitions as shell code and installs whatever packages they point to.

## Dashboard groups and Upgrade All priorities

The dashboard opens in **List view** so you can compare systems by column. Use the view switch beside the search field to choose **Grid view** for individual cards. Your browser remembers your choice, and **Edit mode** keeps the selected view.

Use **Edit mode** on the dashboard to create groups, drag groups into a preferred display order, and drag systems between or within groups. The display order is independent of upgrade execution order. Other system lists, such as the system pickers of schedules and notifications, follow the same order. The **Add System** button beside the search field adds a system. In Edit mode, each row or card offers the same actions as the system page, including an edit button that opens the system's settings, and a menu with **Duplicate**, **Sudoers setup**, **Repository sources**, and **Delete**. A new system goes to the end of **Ungrouped**; a duplicate goes right after the system it was copied from, in the same group and with the same upgrade priority.

Each group, including **Ungrouped**, has an **Upgrade priority** from `0` to `99` (default `1`):

- Lower priority numbers run first.
- Groups with the same priority run in parallel.
- The next priority starts only after all systems at the current priority finish.
- A [pre- or post-upgrade script](#pre--and-post-upgrade-scripts) that does not finish cancels the later priorities in that group, so a rolling upgrade does not take down another node.
- Each system also has an **Upgrade priority** from `0` to `99` within its current group (including **Ungrouped**), with a default of `1`.
- Lower-priority-number systems run first within that group, while systems with the same priority run in parallel.
- System priority is scoped to its group, so groups sharing a priority progress through their own system priorities independently.

**Upgrade All** remains available whenever at least one system with updates is idle. Systems that are refreshing, queued, upgrading, rebooting, repairing package-manager issues, or running another maintenance operation are left out until that operation finishes.

Each system has an **Upgrade All** switch in dashboard Edit mode. Turning it off leaves the system available in the **Upgrade All Systems** modal but unchecked by default. Checkbox changes made inside the modal apply only to that run and do not change the saved preselection.

The **Group badges** toggle adds per-group summaries for up-to-date systems, available updates, reboot requirements, service restarts, lifecycle warnings, check issues, and unreachable systems. The **Group upgrade** toggle adds an **Upgrade** button to each group that has systems with updates. Both preferences are stored in the browser and are disabled by default. Groups can be collapsed individually or all at once outside Edit mode without changing their display or upgrade priority.

The dashboard search also accepts status filters: `is:uptodate`, `is:updates`, `is:reboot`, `is:restart`, `is:os-warning`, `is:issues`, `is:unreachable`, `is:hidden`, `is:hostkey` (a host key that needs approval or has verification turned off), and `is:pkg-issue` (a package manager issue). Prefix a filter with `-` to exclude those systems. `host:<hostname>` shows the systems whose hostname or `hostname:port` matches exactly, ignoring case.

Hidden systems are left out of the dashboard and its counts, but a text or `host:` search finds them, and `is:hidden` lists them all. Edit mode shows them too, so they can be grouped, moved, and given an upgrade priority. Their rows and cards have a dashed border. Click a status count at the top of the dashboard to toggle its filter. Hover over the count for a description. **Needs Reboot**, **Need Service Restart**, and **OS Warnings** appear when at least one system matches or the filter is active.

A banner above the systems shows how many systems in your most recent Upgrade All run have finished and how many failed.

## Read-only systems

Turn on **Read-only system** in a system's settings to only monitor it. The dashboard still refreshes it, reads system info, package details, and repository sources, and keeps its activity history, but runs nothing that changes the host: no upgrades, full upgrades, autoremove, reboots, service restarts, repository source edits, package-manager repairs, post-upgrade scripts, or custom actions.

This holds everywhere these actions can start:

- The system page shows a read-only notice and hides the actions; dashboard rows and cards show a **Read-only** badge.
- **Upgrade All**, group upgrades, and the Upgrade All modal leave the system out.
- Update schedules still refresh it but do not upgrade it. Autoremove, reboot, and custom action schedules skip it and report `skipped N read-only`.
- Telegram does not offer it for upgrades, and Home Assistant shows its update entity without an install button.
- The API answers `409` with `{ "error": ..., "readOnly": true }`. API tokens can turn read-only mode on, but not off.

An operation already running when the system is made read-only is not stopped; it can still be cancelled.

## Scheduling and Upgrade All priorities

Schedules are managed from the **Schedules** page. Existing installs migrate to an enabled **Default refresh** schedule using the previous refresh interval and cache settings.

- **Refresh schedules** re-check scoped systems when cached results are stale.
- **Update schedules** refresh scoped systems first, then upgrade the systems where visible updates remain as one batch, so group and system priorities and [group scripts](#group-scripts) apply as in **Upgrade All Systems**. Systems already queued in another batch are skipped.
- **Reboot schedules** reboot every scoped system. With **Only reboot if required** enabled, they refresh scoped systems first and only reboot those that report a pending reboot; systems with a dismissed reboot warning are skipped.
- **Custom action schedules** run one [custom action](#custom-actions) on the scoped systems that offer it, one system at a time. Scoped systems without the action are skipped.
- **Notification schedules** deliver pending event batches for assigned notification channels.

Schedules use five-field cron expressions in the process timezone. Set Docker `TZ`, such as `TZ=Europe/Berlin`, for local-time scheduling. The default minimum interval is 5 minutes and can be changed with `LUDASH_MIN_SCHEDULE_INTERVAL_MINUTES`.

Update schedules use the same explicit dashboard-group and per-system priorities as manual **Upgrade All Systems** runs. Hidden systems and systems excluded from Upgrade All are not queued unless explicitly included.

Set a refresh schedule's cache duration to `0` to disable cache reuse. Manual refreshes, server restarts, and newly added systems can still trigger checks outside configured schedules. Notification channels can be assigned to multiple notification schedules.

## Notifications

Notification channels are configured from the **Notifications** page. Each channel can choose event types (`updates`, `unreachable`, `appUpdates`, and `rebootRequired`), system scope, immediate or scheduled delivery, and provider-specific settings. `rebootRequired` fires when a refresh first detects a pending reboot and includes the triggering packages when the host provides `/run/reboot-required.pkgs`; it can also be included in scheduled digests. New channels default to `updates` and `appUpdates`. Secrets such as SMTP passwords, app tokens, bot tokens, command tokens, webhook credentials, and sensitive headers are encrypted at rest.

| Type | Best for | Notes |
| --- | --- | --- |
| `Email` | inbox alerts | SMTP with optional auth, a customizable subject prefix, Plain SMTP, STARTTLS, or implicit TLS. Prefer `NODE_EXTRA_CA_CERTS` for private CAs. |
| `Gotify` | self-hosted/mobile push | App token stored encrypted. |
| `MQTT` | brokers, automations, Home Assistant | Generic event publishing plus optional Home Assistant MQTT Update entities. |
| `ntfy` | lightweight push topics | Topic delivery with optional bearer token. |
| `Telegram` | chat alerts and optional commands | Private-chat binding only. Commands are off by default and require confirmations for mutating actions. |
| `Webhook` | custom integrations, chat ops, n8n, Node-RED, Discord | POST/PUT/PATCH, templates, query params, headers, auth, retries, timeout, and Discord preset. |

For email channels, set **Email subject prefix** to a label such as `[LINUX-UPDATE]` to prepend it to every subject, including test emails and scheduled digests. Leave it blank to keep the original subjects.

### MQTT and Home Assistant

`LUDASH_BASE_URL` should be explicitly set for Home Assistant. The MQTT integration can publish one app update entity and one per-system package update entity. Discovery config uses retained payloads; update state and JSON attributes are published on separate retained topics; install commands map to the normal per-system upgrade action when enabled. Notification schedules only affect the generic MQTT event topic, not Home Assistant state.

Per-system attributes include update counts, security counts, reboot state, the number of services that need a restart (`services_needing_restart`), reachability, active operation, detected host metadata, and pending package details. Package entity versions are synthetic fingerprints for the pending update set, not real package-version pairs.

### Telegram

Telegram notification setup:

1. Create a bot with [@BotFather](https://t.me/BotFather).
2. Create a `Telegram` channel in the dashboard and paste the bot token.
3. Save, reopen the channel, click **Create Link**, and open the generated private-chat link.
4. Start the bot in Telegram and use **Send Test** to verify delivery.

Bindings use single-use deep links that expire after 10 minutes and show `unbound`, `pending`, or `bound` status. Changing the bot token clears the binding.

Optional commands are private-chat-only, disabled by default, scoped to the channel's systems, and backed by an auto-generated API token that can check for and apply updates. The token is revoked when commands are disabled, the chat is unlinked, the channel is deleted, or the bot token changes. Supported commands are `/help`, `/version`, `/menu`, `/status`, `/refresh <system-id|all>`, `/packages <system-id>`, `/upgrade <system-id|all>`, `/fullupgrade <system-id|all>`, and `/upgradepkg <system-id> <package>`. Mutating commands require confirmation buttons that expire after 5 minutes.

### Webhooks

Webhook channels support `POST`, `PUT`, and `PATCH`; custom or Discord presets; no auth, bearer auth, or basic auth; text, JSON template, or form bodies; query params; custom headers; timeout; retries; retry delay; and optional insecure TLS for trusted internal targets.

Templates use simple Mustache variable tags. Only dotted `event.*` paths are allowed; sections, loops, and other Mustache control tags are rejected. Common variables include `{{event.title}}`, `{{event.body}}`, `{{event.priority}}`, `{{event.sentAt}}`, `{{event.appName}}` (the configured branding name), totals under `{{event.totals.*}}`, text summaries, JSON payload helpers, and JSON-safe variants such as `{{event.titleJson}}` and `{{event.decoratedTitleJson}}`.

Webhook delivery defaults to a 10-second timeout, 2 retries, and a 30-second retry delay. URLs must be `http` or `https`, embedded URL credentials are rejected, cloud metadata endpoints are blocked, and reserved headers such as `Authorization`, `Host`, `Content-Length`, `Connection`, and `Cookie` cannot be set manually.

## Script Customization and Sudoers

The **Scripts** page exposes the SSH command templates for package-manager detection, update checks, installed-package inventory, package details, issue repair, autoremove, upgrades, selected-package upgrades, system info, reboots, service restarts, pre- and post-upgrade scripts, and custom actions.

Use the list and grid buttons beside the search field to switch between rows and cards. Your browser remembers the Scripts view separately from the dashboard. Cards show all steps and commands. In list view, expand a row to see its steps. You can copy individual commands in either view. Search includes step labels and commands even when the rows are collapsed.

Importable custom package-manager bundles live in [`examples/`](examples/), including a [Docker Compose example](examples/docker-compose-package-manager.json). The Docker Compose example treats services as packages: checks pull images into the local Docker cache and compare them with running containers, while upgrade operations recreate all or selected services. Configure its project path after importing it; the SSH user must be allowed to run Docker. Import the bundle under additional package-manager keys to manage multiple Compose projects on the same system.

- Built-in scripts for APT, DNF, YUM, Pacman, APK, Flatpak, Snap, deb-get, system-info, reboot, and restart services are read-only and can be copied. Update checks and installed-package lists for built-in package managers keep the built-in parser, even after you edit the commands of a copy, so the edited commands must print the same format.
- Custom scripts can define shell steps, operation type, parser settings, installed-package inventory parsing, and system-info section mapping.
- Per-system overrides can replace individual operations such as `apt/check_updates`, `apt/package_info`, `apt/repair_issue`, `apt/autoremove`, `apt/upgrade_all`, `system/reboot`, or `system/restart_services`. A system without an override uses **Standard**: the script set as default, else the built-in script, else the oldest custom script for that operation. The system's **Scripts** dialog names the script Standard uses. Setting a new default does not change systems with an override; the Scripts page lists them and can switch them to Standard.
- Custom package managers can define display labels, parser regexes, optional config entries, and import/export bundles. A system stores a config entry only when it is set to something other than the entry's default, so changing a default reaches every system that has not set its own value. **Reset to default** in the system's **Package managers** dialog removes a value of its own.
- Config entries can be marked **secret** for tokens and passwords. See [Secret config entries](#secret-config-entries).
- Pre- and post-upgrade scripts can run commands around an upgrade. See [Pre- and post-upgrade scripts](#pre--and-post-upgrade-scripts).
- Custom actions add your own commands to the system menu. See [Custom actions](#custom-actions).
- Output rules decide from the exit code and output whether a step succeeded, needs attention, or failed. See [Output rules](#output-rules).
- Used scripts and package managers are protected from accidental deletion.

Command placeholders include `{{package}}`, `{{packages}}`, `{{quotedPackage}}`, `{{quotedPackages}}`, `{{service}}`, `{{manager}}`, `{{config.someKey}}`, and `{{sudo:COMMAND}}`. Custom parser regexes should use named capture groups such as `packageName`, `newVersion`, `currentVersion`, `architecture`, and `repository`. Installed-package regexes can also capture a one-line `summary`.

For restricted automation accounts, use a dedicated SSH user and leave the dashboard sudo password unset. The **Sudoers setup** action, in the actions menu on the system page and on each card in dashboard Edit mode, generates a least-privilege `/etc/sudoers.d` allowlist for the selected system. Review generated files before installing them, keep commands exact, prefer absolute executable paths, leave selected-package wildcard rules commented unless needed, and avoid broad rules such as `NOPASSWD: ALL` or `sudo sh <writable-script>`.

**Read-only lookups** are the one exception to exact, active rules. Some lookups must run as root and take a different argument list every time, such as `deb-get show <app>`. The generated file lists these in their own active section as `<command> *`. Only commands on a fixed allowlist in the dashboard qualify, and only in check or inventory steps. A custom script that passes a variable to any other sudo command still gets a warning instead of a rule.

[Package details](#package-details) lookups never use sudo, so they add nothing to the generated file. This also holds for custom Package details scripts: a script that calls sudo, doas, pkexec, or run0, even quoted or by path, is rejected when it is saved, and the lookup never receives the sudo password. The check guards against mistakes; it cannot stop a command name that is built at run time, so review custom scripts like any other script. They are listed in the system's command reference for review.

Example validation after installing a generated file:

```bash
sudo chmod 440 /etc/sudoers.d/updater-updater
sudo visudo -cf /etc/sudoers.d/updater-updater
```

Package maintenance remains privileged because package scripts run as root. The goal is to limit the dashboard account to the required maintenance commands.

### Pre- and post-upgrade scripts

Use these to prepare a system for patching and restore it afterwards, for example to stop a cluster manager and start it again. Create a custom script with the **Pre-upgrade** or **Post-upgrade** operation on the **Scripts** page. A script only runs where you turn it on:

- **On every system:** star it on the **Scripts** page to make it the default. It then runs on all systems that have no choice of their own, including ones you add later.
- **On one system:** choose **Scripts** in the system's actions menu and pick the script. **Standard** follows the default, and **None** opts the system out, so it stays out even if the default changes.

Each script runs once per upgrade, however many package managers the system has. They wrap Upgrade All, full upgrades, and selected-package upgrades from every source, including schedules, MQTT, Telegram, and the API. Autoremove, repairs, and reboots do not trigger them.

| Situation | Upgrade | Post-upgrade script |
|---|---|---|
| Pre-upgrade script fails, for example by exiting non-zero | Skipped | Does not run, so undo any partial work in the pre-upgrade script |
| Pre-upgrade script is cancelled or interrupted | Skipped | Does not run; the system page offers to run it |
| Upgrade succeeds, fails, or is cancelled | Ran | Runs |
| SSH drops or the host reboots during the upgrade | Reconnects | Runs after reconnecting |
| The host does not come back within 5 minutes | Unknown | Does not run, because the upgrade may still be running; the system page offers to run it |
| The dashboard restarts during an **Upgrade All Systems** run | Resumes | Runs when the upgrade finishes |
| The dashboard restarts during a script in an **Upgrade All Systems** run | Not repeated | Attaches to the running step and runs the remaining steps |
| The dashboard restarts during any other upgrade | Continues on the host | Does not run; the system page offers to run it |
| You cancel while the dashboard is reconnecting and the host cannot be reached | Unknown | Does not run, because the upgrade may still be running; the system page offers to run it |

- **Failures:** a failed pre- or post-upgrade script fails the operation. In an **Upgrade All Systems** run or an update schedule, it also cancels the later priorities in the same dashboard group. Cancelling a pre-upgrade script does the same once it has started on the host, or when a post-upgrade script is already pending, because the node may still be out of service. A post-upgrade script that did not finish leaves a warning on the system page, with buttons to run it or dismiss the warning. Before you run it, check that no upgrade is still running on the host.
- **Steps:** each step runs as its own command with its own shell state, and a failed step stops the script.
- **Sudo:** when the system has a dashboard sudo password, use one `{{sudo:COMMAND}}` per step, because the password is delivered once per step. Scripts that apply to the system, including defaults, are included in the **Sudoers setup** output.
- **Warnings:** a step that an [output rule](#output-rules) marks as a warning does not stop the script. The upgrade still runs, and its result becomes a warning.
- **Environment:** `LUDASH_OPERATION` holds `upgrade_all`, `full_upgrade_all`, `upgrade_package`, or `manual`. Post-upgrade scripts also get `LUDASH_UPGRADE_RESULT` with `success`, `warning`, `failed`, `cancelled`, or `unknown`. `warning` means the upgrade finished but needs attention, for example because an output rule matched, a pre-upgrade script reported a warning, or SSH dropped and the dashboard reconnected. Scripts that check for `success` should also accept `warning`. `sudo` usually does not pass these variables on, so read them in the script itself.
- **Write them to be safe to repeat:** running a pending script from the system page repeats it, and a step that was just starting when the dashboard restarted can run again.

### Group scripts

A dashboard group can also run one pre-upgrade and one post-upgrade script for the whole group, on a system you choose. Use this when a service elsewhere must be stopped while the group is patched, for example a cluster manager in front of several database nodes. The system can be in the group or outside it, and does not need updates of its own.

In dashboard **Edit mode**, open **Group scripts** in the group's header, then pick a **Pre-upgrade** and/or **Post-upgrade** custom script and the system each runs on. Either can be left empty.

Instead of a system, **Runs on** can also be **Each system of this group in the batch**. The script then runs at the same time on every system of the group that the batch upgrades, for example to put each node of a cluster into standby before any of them is patched, and to bring them all back afterwards. Group members without updates, and read-only ones, are left alone. Each phase chooses on its own, so a pre-upgrade script on each node can be paired with a post-upgrade script on a manager, or the other way around.

Group scripts run when a batch upgrades systems of the group: **Upgrade All Systems**, the group's **Upgrade** button, and update schedules. Upgrading a single system from its page, MQTT, Telegram, or the per-system API does not run them.

- **Order:** group pre-upgrade script, then the group's upgrades by system priority (each with its own pre- and post-upgrade scripts), then the group post-upgrade script. Each group script runs once per batch, or once on each of the group's systems in the batch.
- **One batch at a time:** when two batches upgrade systems of the same group and either runs group scripts, the later batch waits until the earlier one has finished with the group, so one batch's post-upgrade script cannot bring the group back while the other is still upgrading it. A batch also waits while the group's post-upgrade script runs from the dashboard warning, including after a dashboard restart.
- **Pre-upgrade fails:** the group's upgrades and its post-upgrade script are skipped. If it was cancelled or interrupted after it started on the host, the dashboard shows a warning on the group with buttons to run the post-upgrade script or dismiss the warning.
- **Pre-upgrade fails on one of several systems:** when it runs on each system, a failure on any of them still skips all of the group's upgrades. The post-upgrade script still runs to bring back the systems where the pre-upgrade script succeeded: on each of those systems when it also runs on each system, or once when it runs on one system. When both run on each system, a system whose pre-upgrade script failed is skipped. If a pre-upgrade run was interrupted, the dashboard may have lost track of it, so no post-upgrade script runs until you check it, as described below.
- **Post-upgrade:** runs even when upgrades failed or were held back. If it fails, the batch fails and the group shows the same warning. It does not run when the dashboard lost track of an upgrade in the group, for example because the host did not come back after SSH dropped, since that upgrade may still be running. The batch fails and the group shows the warning instead; run the script from there once the upgrade has finished. Until you do, or dismiss the warning, later batches do not run the group's post-upgrade script either, even when they upgrade the same host again, because the lost upgrade may use another package manager. The warning names the hosts, and **Run** asks you to confirm that their upgrades have ended.
- **Running it from the warning:** `LUDASH_GROUP_SYSTEMS` holds the systems of the batches that left the script pending, not every system now in the group. A later batch whose post-upgrade script succeeds clears the warning only for its own systems. While the warning is shown, or a batch of the group is queued or running, the post-upgrade script cannot be switched to another script or system, or between one system and each system; removing it is allowed and clears the warning.
- **On each system:** a post-upgrade script that runs on each system is owed only to the systems where it failed or did not run. Running it from the warning repeats it on just those systems, all at once, and clears each system where it succeeds. If the warning holds no systems, it runs on the group's systems that are not read-only. A system it is owed to cannot be deleted, and the run is refused while one of them is read-only.
- **Update schedules:** a group script that does not pass makes the schedule's result a warning, even when every upgrade succeeded.
- **Restarts:** a dashboard restart resumes the batch; a running group script attaches to its running step, and a pending post-upgrade script still runs. If the system it runs on was made read-only in the meantime, the step already running is followed to its end but no further step starts.
- **Environment:** `LUDASH_OPERATION` (`upgrade_all`, or `manual` when run from the warning), `LUDASH_GROUP_NAME`, and `LUDASH_GROUP_SYSTEMS` with the names of the group's systems in the batch, one per line. The post-upgrade script also gets `LUDASH_UPGRADE_RESULT` with the group's worst result: `failed`, `cancelled`, `warning`, `success`, or `unknown`.
- **Activity:** the runs appear in the activity history of the system they run on. A batch is refused while that system is read-only, and a script that a group uses cannot be deleted. A group cannot be deleted while a batch still has work for it, and the system a group script runs on cannot be deleted while that script is queued, running, or still owed.
- **Sudo:** the **Sudoers setup** output of the system a group script runs on includes that script's commands. A script that runs on each system is included in the output of every system in the group. A system that leaves the group while the post-upgrade script is still owed to it keeps that script's commands until it has run or the warning is dismissed.

### Custom actions

Custom actions add your own commands to the menu next to **Reboot** on the system page, for example to recreate a Docker Compose stack with `docker compose up -d --force-recreate`. Create a custom script with the **Custom action** operation on the **Scripts** page. Its name becomes the menu entry, and its description is shown when you confirm the run. A system can offer any number of actions:

- **On every system:** star the action on the **Scripts** page. It is then offered on all systems, including ones you add later, and several actions can be starred at once.
- **On one system:** choose **Scripts** in the system's actions menu and tick the action under **Custom actions**. Unticking an action that is on every system turns it off for that system only.

Running an action asks for confirmation, then streams the output to the system page and stores it in the activity history. It can be cancelled like other operations. It cannot start while another operation runs on the system. A [custom action schedule](#scheduling-and-upgrade-all-priorities) can run it on a cron schedule; a scheduled run waits for the other operation to finish instead.

- **Steps:** each step runs as its own command with its own shell state, and a failed step stops the action. Use one `{{sudo:COMMAND}}` per step when the system has a dashboard sudo password. Actions a system offers are included in its **Sudoers setup** output.
- **Results:** a non-zero exit code fails the action. [Output rules](#output-rules) can turn a result into a warning or a failure instead.
- **Environment:** `LUDASH_TRIGGER` holds `manual` or `schedule`.
- **Restarts:** the running step keeps going on the host if SSH drops or the dashboard restarts. After a dashboard restart, the activity entry becomes a warning and the remaining steps do not run.
- **Permissions:** read-only users cannot run actions. API tokens need the `updates:apply` permission, and they cannot change which systems offer an action.
- **Deleting:** an action that systems offer or a schedule runs cannot be deleted. Unstar it, untick it on its systems, and remove the schedule first.

### Output rules

By default, exit code 0 means success and anything else means failure. Some package managers do not follow that. A self-compiled OpenWrt image can make `apk` report `1 error` and exit with 1 on every run although each upgrade worked, and other tools print errors while exiting with 0. Output rules let a custom script decide instead.

Open a custom script on the **Scripts** page, or copy a built-in one, and add rules under **Output rules**. Each rule has:

| Field | Meaning |
|---|---|
| **Step** | Limits the rule to one step. Only for operations whose steps run as separate commands. |
| **Exit codes** | Comma-separated exit codes. Empty matches any exit code. |
| **Output matches** | A regular expression that must match the output. `^` and `$` match at line starts and ends. |
| **Output does not match** | A regular expression that must not match the output. |
| **Result** | **Success**, **Warning**, or **Failed**. |
| **Message** | Optional text for warnings and failures. `$<name>` inserts a named group from **Output matches**. |

- A rule needs exit codes, an output pattern, or both. All of its conditions must hold.
- Rules are checked in order and the first match decides. Without a match, the usual exit-code handling applies, so a script without rules behaves exactly as before.
- Rules read the step's combined stdout and stderr as shown in the activity log. Very long output is read from its last 256 KiB.
- Patterns that can take very long to match, such as nested repeats like `(a+)+` or backreferences, are rejected. As a safeguard, each pattern may run for at most 100 ms. A pattern that takes longer is skipped, the live output shows a warning, and the next rule is checked. **Try the rules** applies the same limit and says which rules it skipped.
- **Try the rules** below the list tests them against pasted output without saving.

Where rules apply:

| Operation | Rules see |
|---|---|
| Check updates, installed packages, issue repair, pre- and post-upgrade scripts | Each step on its own. Rules can be limited to a step by its label. |
| Upgrade all, full upgrade, selected-package upgrades, autoremove | The steps run as one command that stops at the first failed step, so rules see the combined output and the final exit code. |
| Detection, system info, reboot | No rules. |

What each result does:

- **Success** treats the result as successful, even with a non-zero exit code. In update checks it also hides the parser's warning for that step.
- **Warning** keeps going but flags the result: the step and the operation show a warning, schedules and **Upgrade All Systems** count it as a warning, and post-upgrade scripts get `LUDASH_UPGRADE_RESULT=warning`.
- **Failed** fails the result even with exit code 0. Where steps run separately, a failed step stops the script, as a non-zero exit code would.
- Rules only change how a result is reported. Parsers still read update lists, pins, and installed packages from the output as usual. Results the dashboard has to guess after a reboot, without a real exit code, are never matched.

Example for the `apk` case above. On a copy of **Upgrade all** for APK:

| Output matches | Output does not match | Result | Message |
|---|---|---|---|
| `^(?<count>\d+) errors?;` | `^ERROR:` | Warning | `apk counted $<count> pre-existing error(s)` |

A copy of the APK update check can do the same for its **Detecting kept-back packages** step with the result **Success**. Real problems, such as `ERROR: unable to select packages`, still fail.

Rules are part of the script, so they are included when you export and import custom package-manager bundles.

### Secret config entries

Mark a config entry as secret when a script needs a token or password, for example a GitHub token that raises API rate limits. A secret entry has no default value. Instead, it names the environment variable the script reads, such as `DEBGET_TOKEN`. Each system then assigns a **Secret** credential from the **Credentials** page.

- The value is stored encrypted, like every other credential. It is never returned by the API, included in bundle exports, or copied anywhere except the systems that reference it.
- At run time the dashboard sends the value over the SSH channel's stdin, ahead of the sudo password. A short preamble reads it into the environment variable. The command text, the process list on the host, the detached script in `/tmp`, the activity history, and the command shown in the browser contain only the variable name.
- Command output is redacted of the value before it is streamed, stored, or logged. Values shorter than 6 characters are not redacted.
- Scripts reference the variable, for example `"$DEBGET_TOKEN"`. `{{config.<key>}}` placeholders are rejected for secret entries.
- Enable **Keep through sudo** on the entry when a root command needs the variable. sudo's default `env_reset` drops it otherwise, so the generated sudoers file adds `Defaults:<user> env_keep += "DEBGET_TOKEN"`. Command rules stay exact, and the value never appears in sudo's command line or auth log. Accounts with full sudo access need this line too. Names that change shell, loader, interpreter, or sudo behavior, such as `PATH`, `LD_*`, `BASH_ENV`, `PYTHONPATH`, or `SUDO_*`, are rejected.

The tool that receives the secret decides what happens next. A tool that passes it to `curl` on the command line makes it visible in the host's process list while that command runs.

## Service Restarts

After an upgrade, running services can keep using the old version of a binary or library until they restart. Systems with service restart detection turned on check for this on each refresh, on every distribution, independent of the package manager and without tools such as `needrestart`:

1. It lists the files each process has mapped that were deleted or replaced, from `/proc/<pid>/maps`. Only executable mappings of files under `/usr`, `/lib*`, `/bin`, `/sbin`, and `/opt` count, as in `needrestart`. A replaced binary or library always maps code; data files and IL-only .NET assemblies that an app compiles to disk, loads, and deletes do not.
2. It maps each process to its systemd unit or OpenRC service through `/proc/<pid>/cgroup`. Processes in containers, LXC guests, and user sessions are left out.

Detection is off by default, because without root it needs a sudoers rule (see below). Without that rule, sudo refuses the scan on every refresh and logs each refusal, and many distributions mail root about it. Turn it on with **Enable** in the notice on the system page, or with **Detect services that need a restart** in the system's settings. The notice can be dismissed for one system, or for all systems with **Dismiss for all systems**; **Settings > General > Offer service restart detection** shows it again. Turning detection off discards the system's list.

The system page lists the flagged services with their processes and replaced files, and **Restart selected** restarts up to 50 of them with `systemctl try-restart` or `rc-service --ifstarted <name> restart`. Both restart only services that are still running, so a service stopped since the last scan stays stopped. Each service restarts in its own command, so one failure or timeout does not stop the others. System info is collected again afterwards. If that check does not finish, the list is marked out of date and restarts are blocked until the next refresh. Changing a system's host, port, user, ProxyJump, or trusted host key discards its list, because the entry may now reach a different machine. The same change on a jump host discards the lists of every system that connects through it, and a refresh that was running through the old route is dropped. Dashboard rows and cards show the count, and `is:restart` filters for these systems.

Some services are listed but not preselected or counted, because a restart can drop sessions, networking, containers, guests, or cluster membership: D-Bus, `systemd-logind`, gettys, `user@` units, display managers, network services, Docker, containerd, Podman, libvirt, LXC, Proxmox cluster and HA services, Corosync, and `unattended-upgrades`. Edit the **Skip list** on the system page to change this per system. Patterns accept `*` and `?`, and the `.service` suffix is optional. When systemd itself (PID 1) or a process outside a service uses replaced files, the page says so; reboot, or run `systemctl daemon-reexec` for systemd.

Limits:

- Only memory-mapped files are detected. Daemons written in interpreted languages such as Python or Perl are not flagged when only their scripts change, unless needrestart is turned on (see below).
- Updated container images are not detected. Restarting a container is outside this check.

Listing other users' processes needs root. When the SSH user is not root, the scan runs this exact command through sudo:

```sudoers
updater ALL=(root) NOPASSWD: /usr/bin/find /proc -mindepth 2 -maxdepth 2 -name maps -exec /bin/grep -HsF deleted {} + -o -path /proc/1/root -print
```

`grep` has an absolute path because `find` starts it as root. The command always prints `/proc/1/root`, which tells the dashboard that the scan actually ran. Once detection is on, **Sudoers setup** includes this rule as an active rule. Without it, sudo refuses the scan and the system page reports that the check was skipped. Hosts without `/bin/grep` report the check as not available. Restart rules are commented out: the generated file lists one exact rule per service the last scan flagged, plus a wildcard rule. Every restart rule stays commented, including fixed commands from custom restart scripts. Uncomment the exact rules for the services you want to restart from the dashboard:

```sudoers
# updater ALL=(root) NOPASSWD: /usr/bin/systemctl try-restart -- nginx.service
# updater ALL=(root) NOPASSWD: /usr/bin/systemctl try-restart -- *
```

Avoid the wildcard: it lets the account restart any running unit, such as `sshd` or networking, and so interrupt the host.

### needrestart

On hosts with [needrestart](https://github.com/liske/needrestart) installed, turn on **Also ask needrestart** under **Detect services that need a restart** in the system's settings. Each refresh then also runs `/usr/sbin/needrestart -b -m a` as root. Batch mode (`-b`) only reports and never restarts anything, whatever `needrestart.conf` says. Advanced mode (`-m a`) is set because in easy mode (`$nrconf{ui_mode} = 'e'`) even batch mode lists no services. needrestart also checks interpreted daemons: it flags a Python, Perl, or Ruby service when its scripts or modules are newer than the process, which `/proc/<pid>/maps` cannot show. Its check goes by file times, so it can flag services that do not need a restart.

The services it reports join the list, the skip list applies to them, and they restart the same way. Services only needrestart reports show "Reported by needrestart" instead of processes and files. needrestart also names PID 1 (`systemd-manager`, or `sysv-init`) and `systemd --user` managers (`systemd-user`) as if they were services; they are not added to the list. PID 1 gets the same note as when the dashboard's own scan finds it, and user managers are left to the users who own them, like other processes in user sessions. If needrestart is missing, does not start, or exits with an error, the list notes it, drops whatever needrestart reported in that run, and keeps the dashboard's own scan. When it runs through sudo and prints nothing, the dashboard cannot tell a sudo refusal from a failed start, so the note names both; run `sudo /usr/sbin/needrestart -b -m a` on the host to see which. Turning the option off removes the services only needrestart reported, and they can no longer be restarted from the dashboard.

needrestart also reports whether the running kernel is older than the installed one (`NEEDRESTART-KSTA` 2 or 3) and whether the loaded CPU microcode is older than the installed one (`NEEDRESTART-UCSTA` 2). Either one marks the system as needing a reboot, even without `/run/reboot-required`, for example after installing a self-built kernel. needrestart compares the running kernel with the image it would boot, which can be another variant, such as the newer `linux` kernel on an Arch host running `linux-lts`. A kernel finding therefore counts only when the expected kernel is a newer release of the running variant. The reboot banner then names the running and installed versions. needrestart checks the kernel and microcode only when it runs as root, skips both in containers, and skips microcode in virtual machines. A reboot is flagged only from a needrestart run that succeeded in the same refresh, and dismissing the warning hides it until the next boot, as with other reboot warnings.

The option is per host: changing a system's host, port, user, ProxyJump, or trusted host key turns it off, and so does such a change on any jump host it connects through. Duplicates start with it off, so it runs only where someone checked that the package is patched. needrestart can also report SysV init scripts. On hosts with neither systemd nor OpenRC they are listed but cannot be restarted with the built-in restart script, or with a copy whose commands are unchanged; assign a restart script with commands for that init system to restart them from the dashboard.

> [!WARNING]
> needrestart has had several flaws that let a local user gain root while it runs, including CVE-2022-30688, CVE-2024-48990, CVE-2024-48991, CVE-2024-48992, and CVE-2024-11003, fixed upstream in 3.6 and 3.8, and later issues such as Ubuntu's [USN-9151-1](https://osv.dev/vulnerability/USN-9151-1) for 3.11-based packages. No version number is safe on its own: distributions backport fixes without changing it. Turn the option on only where needrestart has all current security updates from your distribution, keep it updated, and check your vendor's advisories. The option is off by default for this reason, and because it adds one more sudo command to every refresh.

When the SSH user is not root, add this rule; **Sudoers setup** includes it as an active rule while the option is on:

```sudoers
updater ALL=(root) NOPASSWD: /usr/sbin/needrestart -b -m a
```

## Repository Sources

The **Repository sources** action, in the actions menu on the system page and on each card in dashboard Edit mode, opens a modal with the repository files of the system's active package managers. The files are read over SSH as the SSH user, without sudo, each time the modal is opened or refreshed.

| Manager | Files |
| ------- | ----- |
| APT | `/etc/apt/sources.list`, `/etc/apt/sources.list.d/*.list`, `/etc/apt/sources.list.d/*.sources` |
| DNF | `/etc/yum.repos.d/*.repo`, `/etc/distro.repos.d/*.repo`, `/usr/share/dnf5/repos.d/*.repo` (view only) |
| YUM | `/etc/yum.repos.d/*.repo` |
| Pacman | `/etc/pacman.conf`, `/etc/pacman.d/*mirrorlist` |
| APK | `/etc/apk/repositories`, `/etc/apk/repositories.d/*.list` |
| Flatpak | `/var/lib/flatpak/repo/config`, `/etc/flatpak/remotes.d/*.flatpakrepo` (view only; use `flatpak remote-*`) |

Credentials in URLs (`https://user:pass@...`) and `password`, `token`, or `secret` fields are masked before content leaves the server.

Editing is off by default. Turn on **Allow repository source editing** in the system settings to edit existing files of that system; while it is off, the modal links to the system settings. Read-only users and API tokens cannot edit or change the setting.

- **One file at a time:** while a file is being edited, the modal can only be closed with **Cancel**, so an unsaved edit is not lost to Escape or a click outside.
- **Review before writing:** saving first validates the syntax of one-line APT entries, deb822 stanzas, and INI section headers, then shows a diff of the change against the file currently on the host. The file is written only after you confirm.
- **Concurrent changes:** if the file changed on the host since it was loaded, the save is rejected and the file must be reloaded.
- **How it is written:** the new content travels base64-encoded over the SSH channel's stdin. Root writes the file directly. Other users go through `sudoedit`, which copies the file to a temporary file owned by the SSH user, lets a throwaway editor script in `/tmp/ludash_*` replace that copy, and installs it as root. `sudoedit` refuses symlinks and keeps the file's owner and mode. The dashboard reads the file back afterwards to confirm that it changed. Nothing is installed on the host.
- **History:** each save is recorded in the activity history with a unified diff.
- **Not editable from the dashboard:** files with masked credentials (they would be lost), files over 64 KiB, files that are not valid UTF-8, vendor files, and Flatpak remotes. New files cannot be created yet.

For restricted SSH users, each file needs an exact `sudoedit` rule. When editing is enabled, the **Sudoers setup** output lists one commented rule per file found on the host:

```sudoers
# updater ALL=(root) NOPASSWD: sudoedit /etc/apt/sources.list.d/debian.sources
```

Uncomment only the files you want to edit. Write access to repository sources is root-equivalent: a repository decides which packages the next upgrade installs, and package scripts run as root. Only add repositories you trust, and run **Check for updates** after an edit to confirm the package manager accepts the new configuration.

## SSH-Safe Maintenance

Upgrade operations and autoremove run through detached remote scripts with `nohup`, so they continue if SSH disconnects or the dashboard restarts. The dashboard streams output with `tail --pid`, captures the exit code from a companion file, and marks setup failures as failed instead of falling back to unsafe direct execution. If monitoring disconnects mid-operation, the remote process may still be running and the UI reports that warning.

| Operation | SSH-safe |
| --- | --- |
| Upgrade all packages | Yes |
| Full/dist upgrade | Yes |
| Upgrade selected packages | Yes |
| Autoremove unused packages/runtimes | Yes |
| Pre- and post-upgrade scripts | Yes |
| Custom actions | Yes |
| Check for updates | No, read-only and retryable |
| Reboot | No, fire-and-forget |

If a sudo password is configured, it is sent only over the live SSH stdin stream to the privileged command. It is never written to files or environment variables. SSH-safe operations are marked with an **SSH-safe** badge in activity history.

## Distribution Lifecycle Warnings

The dashboard records `/etc/os-release` fields during refreshes and compares them with a bundled lifecycle catalog. Warnings appear on the dashboard and the system detail page when a release is near EOL, fully EOL, or in reduced support such as Debian LTS after regular Debian Security Support.

Lifecycle warnings are shown alongside patch status. A fully patched system still counts as up to date while its release receives updates, including during reduced support such as Debian LTS. Only a fully EOL release is excluded, because a system with no updates available may simply have no more patches coming.

For Red Hat Enterprise Linux, Rocky Linux, and AlmaLinux, the end of full support is shown for information only. These releases keep receiving security fixes in the maintenance phase, so they warn only before the final EOL date.

The warning window is configurable with **EOL Warning Window** under **Settings > General** and defaults to 180 days. Lifecycle detection is on by default; turn off **Distribution lifecycle detection** in the same section to hide all lifecycle status and warnings. Supported catalog keys are `ubuntu`, `debian`, `devuan`, `fedora`, `rhel`, `rocky`, `almalinux`, `centos`, `centos-stream`, `alpine`, and `proxmox`. Derivatives are matched only by their own `ID`; a distribution that is merely `ID_LIKE=debian` shows an unknown lifecycle status instead of being compared against unrelated Debian releases.

Lifecycle data is generated at build time by `scripts/generate-distro-lifecycle-data.mjs` from `https://endoflife.date/api`. The generated data lives in `server/generated/distro-lifecycle-data.json`, with `server/default-distro-lifecycle-catalog.json` as an offline fallback. `pnpm run build` runs the generator before compiling and keeps or falls back to local data if the remote API is unavailable.

Use a custom source catalog for repeatable builds:

```bash
LUDASH_EOL_CATALOG_FILE=/path/to/my-eol-catalog.json pnpm run generate:eol
# or
LUDASH_EOL_CATALOG_FILE=/path/to/my-eol-catalog.json pnpm run build
```

Custom catalogs use the same shape as `server/default-distro-lifecycle-catalog.json`; each entry needs `cycle` and `eol`, with optional `supportEnd`. A product can also set `supportLabel`, `finalSupportLabel`, and `supportEndWarning: false`, which shows `supportEnd` without warning about it.

If you edit `server/generated/distro-lifecycle-data.json` directly, remember that `pnpm run build` regenerates it. Use `LUDASH_EOL_CATALOG_FILE` for repeatable custom data.

## Debugging SSH Connection Failures

For container installs, set `LUDASH_LOG_LEVEL=debug` and inspect logs:

```bash
docker logs -f linux-update-dashboard
```

At `info`, logs include startup, configuration, warnings, and errors. `debug` adds attempt-scoped SSH diagnostics and routine scheduler refresh logs. Failed test-connection requests include a debug reference ID you can match against logs.

Logged SSH diagnostics are limited to safe metadata such as host, port, username, auth type, elapsed time, and filtered auth/debug events. Passwords, sudo passwords, private keys, passphrases, tokens, and raw SSH payloads are never logged. Avoid leaving debug logging enabled longer than needed.

If a login banner is sent by the SSH server, Test Connection shows it below the error. The banner is not written to the logs because it can contain one-time links. "Authentication did not complete" means the handshake succeeded but the server held the login open until the timeout. A common cause is [Tailscale SSH](https://tailscale.com/kb/1193/tailscale-ssh) with an ACL rule set to `"action": "check"`: it ignores the configured credentials and waits for a browser re-authentication that the dashboard cannot perform. Use `"action": "accept"` for the dashboard host, or disable Tailscale SSH on the target so its regular SSH server answers.

## Security

- Credentials and notification secrets are encrypted at rest with AES-256-GCM and per-entry random IVs/auth tags.
- Encryption keys can be raw base64 or passphrases derived via PBKDF2-SHA256 with 480k iterations and a per-instance salt.
- Sessions use HTTP-only, SameSite=Lax JWT cookies signed with HS256.
- State-changing API requests require a per-session CSRF token header.
- API inputs use strict type, format, and range validation.
- Auth endpoints are rate-limited: setup 3/min, login and WebAuthn verify 5/min, and failed bearer token attempts 20/min per IP.
- API tokens are hash-only, limited to chosen permissions, skip CSRF as stateless bearer requests, and are blocked from management endpoints. They can only configure SSH connections with the opt-in add or edit permission.
- Password login uses timing-safe dummy-hash comparisons to reduce username enumeration risk.
- OIDC client secrets are encrypted at rest and can use private/self-signed CAs through `NODE_EXTRA_CA_CERTS`.
- Per-system mutexes and a semaphore-based SSH connection limit prevent conflicting or runaway SSH operations.

## Architecture

- **Client:** React, React Router, TanStack Query, Vite, Tailwind CSS in `client/`; production output goes to `dist/client`.
- **Server:** Node.js and Hono in `server/`; compiled output goes to `dist/server`.
- **Database:** SQLite with Drizzle schema/migrations; startup creates and upgrades schema automatically.
- **SSH:** `ssh2` connection manager, package-manager parsers, command scripts, output streaming, ProxyJump support, and host-key validation.
- **Runtime services:** scheduling, caching, notification delivery, MQTT/Home Assistant state, app update checks, and distribution lifecycle resolution.

## Project Structure

```text
├── .github/                  # CI/CD workflows and Dependabot
├── assets/                   # Logo assets served by the app
├── client/                   # React SPA, routes, hooks, components, styles, locales
├── docker/                   # Dockerfile, compose, entrypoint, test systems
├── examples/                 # Custom package-manager examples
├── screenshots/              # README screenshots and capture scripts
├── scripts/                  # Build-time helper scripts
├── server/                   # Hono backend, auth, db, routes, services, ssh
├── shared/                   # Code used by both client and server (branding theme, API token permissions, custom links)
├── tests/                    # Vitest client, server, shared, and integration tests
├── run.sh                    # Local dev/production/test runner
├── reset-dev-branch.sh       # Reset dev branch to main
├── vite.config.ts            # Vite + Tailwind config
└── package.json
```

## Development

Use the helper:

```bash
./run.sh dev    # hot reload, backend :3001, client :5173
./run.sh        # build and start production server on :3001
./run.sh test   # production server plus Docker test systems
```

Or use pnpm directly:

```bash
pnpm run dev
pnpm run dev:server
pnpm run dev:client
pnpm test
pnpm run check
pnpm run screenshots   # regenerate the README screenshots; needs Chrome and free ports 3001 and 5173
```

### Test Systems

`./run.sh test` stops running services, builds and starts 19 Docker SSH fixtures, builds the frontend, and starts the production server on `:3001`. Add test systems in the dashboard with `host.docker.internal` or `172.17.0.1` on Linux and the matching SSH port.

Shared credentials:

- User `testuser`, password `testpass`
- `Sudo password`: `testpass` for `ludash-test-ubuntu-sudo` and `ludash-test-debian-fish-sudo`, optional for most others
- `ludash-test-ubuntu-root` also accepts `root` / `testpass` for root-login banner testing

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

Fixtures pin older package versions from archived or local repositories while current repos stay active, so package-manager checks report deterministic pending updates. Special fixtures cover kept-back packages, partial multi-manager failures, DNF GPG prompts, DNF EULA prompts, interrupted dpkg repair, root-login behavior, and custom package manager examples in [`examples/`](examples/).

The custom package-manager container uses local npm/Python repositories and deterministic Docker Compose/Hermes command fixtures. Build it and run every example end to end with:

```bash
docker compose -f docker/test-systems/docker-compose.yml up -d --build custom-package-managers
LUDASH_RUN_DOCKER_INTEGRATION=1 pnpm vitest run tests/server/custom-package-manager-examples.integration.test.ts
```

Import the JSON bundles from [`examples/`](examples/) on the dashboard's **Scripts** page. Then add the container as `localhost:2017` with `testuser` / `testpass`, disable its built-in APT manager, and run a check. Every custom example reports one update from `1.0.0` to its fixture target; **Upgrade all** installs them through the same persistent SSH workflow used for normal systems. Reset all fixtures to `1.0.0` whenever you want to repeat the test:

```bash
docker exec -u testuser ludash-test-custom-package-managers \
  /opt/ludash-custom-package-managers/reset-fixtures.sh
```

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

Most test users are restricted through least-privilege sudoers allowlists in [`docker/test-systems/sudoers/`](docker/test-systems/sudoers/). Selected-package operations use reviewed argument wildcards only where a fixture needs them.

Docker integration tests are opt-in, for example:

```bash
LUDASH_RUN_DOCKER_INTEGRATION=1 pnpm vitest run tests/server/apt-sudo-password.integration.test.ts
LUDASH_RUN_DOCKER_INTEGRATION=1 pnpm vitest run tests/server/secret-env.integration.test.ts
LUDASH_RUN_DOCKER_INTEGRATION=1 pnpm vitest run tests/server/deb-get.integration.test.ts
```

### Branch Management

Reset `dev` to `main` and force push:

```bash
./reset-dev-branch.sh
```

## Translations

Translations live in `client/locales/`. Browser-language detection applies to the UI. Server-generated text such as notifications and scheduled messages uses the saved language setting; with **Browser default**, background server text falls back to English because no browser locale is available.

Contributions for corrections, more natural wording, and new languages are welcome. Keep the same keys as `client/locales/en.json`.

## Star History

[![Star History Chart](https://api.star-history.com/chart?repos=TheDuffman85/linux-update-dashboard&type=date&legend=top-left&sealed_token=_TF5KvLbI4wQCiSMtmakMuslJe18ZclYG1CFH7MmKRXntT6PIhAakxsw3f13aVeyokbsDm-evZRWm7cN7ihV_Zdq35XoCX3aggFUZ7tjUOqg_AufFZzMuQ)](https://www.star-history.com/?repos=TheDuffman85%2Flinux-update-dashboard&type=date&legend=top-left)

## Related Projects

<table>
  <tr>
    <td width="80" align="center" valign="middle">
      <a href="https://github.com/TheDuffman85/crowdsec-web-ui">
        <img src="https://raw.githubusercontent.com/TheDuffman85/crowdsec-web-ui/main/client/public/logo.svg" alt="CrowdSec Web UI Logo" width="56" />
      </a>
    </td>
    <td valign="middle">
      <a href="https://github.com/TheDuffman85/crowdsec-web-ui"><strong>CrowdSec Web UI</strong></a><br />
      A self-hosted web dashboard for CrowdSec to review alerts, manage decisions, configure notifications, and optionally view runtime metrics.
    </td>
  </tr>
</table>
