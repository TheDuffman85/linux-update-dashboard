# Linux Update Dashboard API

All API routes are served below `/api` and return JSON unless a route explicitly redirects, upgrades to WebSocket, or returns an attachment-style JSON export. The browser UI authenticates with an HTTP-only session cookie; external consumers can use bearer API tokens where allowed.

All HTTP endpoints require authentication unless noted. `GET /api/health` bypasses auth only for loopback requests, which is used by the Docker health check. Auth setup/login routes are intentionally public so first-run setup and login can work.

State-changing browser requests are protected by CSRF middleware. Bearer token requests are stateless and do not use CSRF, but tokens cannot access management endpoints, except for [reading credentials](#credentials) that allow it.

## API Tokens

Create and manage tokens from **Settings > API Tokens**.

- Access: every token can read (`GET`, `HEAD`, `OPTIONS`). Write access comes from the token's permissions. See [Token permissions](#token-permissions).
- Expiry options: 30, 60, 90, 365 days, or never.
- Storage: only the SHA-256 token hash is stored; the plain token is shown once.
- Limit: 25 tokens per user.
- Scope: tokens cannot access `/api/auth`, `/api/settings`, `/api/tokens`, `/api/passkeys`, `/api/notifications`, `/api/schedules`, `/api/scripts`, `/api/custom-links`, `/api/users`, `/api/account`, `/api/telegram`, or `/api/mqtt`. In `/api/credentials` they can only read, and only credentials that [allow use by API](#credentials).
- Owner: tokens stop working while their owner is disabled and are deleted with the owner.
- SSH safety: tokens cannot change script overrides, `pkgManagerConfigs`, or `repositorySourceEditingEnabled`, or edit repository sources. Without `systems:add` or `systems:edit` they cannot configure SSH connections. They can make a system read-only, but not turn read-only mode off.
- Rate limit: failed bearer attempts are limited to 20/min per IP.

Example:

```bash
curl -H "Authorization: Bearer ludash_..." http://localhost:3001/api/dashboard/stats
```

### Token permissions

Every token can read. Write access depends on these permissions:

| Permission         | Allows                                                                                                                                 |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `updates:check`    | Check systems, refresh the cache, cancel running operations.                                                                           |
| `updates:apply`    | Upgrades, autoremove, package-issue repair actions, service restarts, reboot, running a post-upgrade script that did not finish, running custom actions. |
| `systems:organize` | Dashboard groups, order, priorities, upgrade options, hiding updates, dismissing notices and issues, revoking a trusted host key.      |
| `systems:remove`   | `DELETE /api/systems/:id`.                                                                                                             |
| `systems:add`      | `POST /api/systems` and `POST /api/systems/test-connection` for new systems.                                                           |
| `systems:edit`     | `PUT /api/systems/:id`, turning service restart detection on or off, the service-restart skip list, choosing a system's custom links, `POST /api/systems/test-connection` including existing systems and their host keys, revoking a trusted host key. |

A missing permission returns `403`. A token never exceeds its owner's role, so a token of a read-only user or SSO role can only read, whatever its permissions.

Tokens from before permissions existed were migrated: read-only tokens have no permissions, and read/write tokens have `updates:check`, `updates:apply`, `systems:organize`, and `systems:remove`.

`systems:add` and `systems:edit` let the token choose the host a stored credential connects to, so a stored password or sudo password is sent to that host. Only grant them to tokens you protect like an administrator password.

These tokens can only use credentials with **Allow use by API** (`apiAccess`) turned on, which is off by default. Requests that use another credential return `403`:

- Adding a system or testing a connection needs it for every credential in the request. Duplicating with `sourceSystemId` also needs it for the source's credential. With a jump host, it also needs it for the SSH credential of every jump host on the way.
- Changing a system's host, port, credential, or jump host, turning off its host-key verification, or trusting a new host key needs it for every credential the system uses, including registry logins. It also needs it for the SSH credential of every jump host on the way, and for the credentials of systems that connect through it without host-key verification.
- Trusting a new host key with `POST /api/systems/test-connection` needs the same for the system the key belongs to.
- Other changes, such as renaming a system, work with any credential the system already uses. Using one of its secrets for another package manager setting needs it for that secret.

To add a system with host-key verification:

1. Call `POST /api/systems/test-connection` with `hostname`, `port`, and `credentialId`. `GET /api/credentials` lists the credentials the token can use. For an unknown host, the response contains `hostKeyChallenges` and `trustChallengeToken`.
2. Compare the challenge's `fingerprintSha256` with the expected fingerprint, then repeat the call with `trustChallengeToken` and exactly these challenges as `approvedHostKeys`. With jump hosts, each host can need its own approval, so repeat this step as long as the response contains `hostKeyChallenges`. The approval expires after five minutes, and is refused if the jump hosts are not the ones, at the same addresses, that the connection was tested through. Approved keys of jump hosts, and of an existing system at the address and through the jump host it is saved with, are stored right away. Any other key is only stored when the system is saved with the token below. `hostKeyApproval` in the response says which applies to the system's own key (`stored` or `pending`); without it, as when the login fails, the key has to be approved again. Once the connection works, the response contains `validatedConfigToken`. It also contains `detectedManagers` with its `detectionRevision`, unless detection fails or does not finish for every package manager. Send `validatedConfigToken`, `detectionRevision`, and the managers as `detectedPkgManagers` when creating or updating the system; a system saved without a current `detectionRevision` detects its package managers again at its next check. A list whose `detectionRevision` was found over another connection than the one saved is ignored, and the next check detects instead.
3. Call `POST /api/systems` with `name`, the same connection fields, and `validatedConfigToken`.

Both `POST /api/systems/test-connection` and `POST /api/systems/:id/detect-package-managers` can return an optional `detectionWarnings` array. Each entry has an `engine` (`docker` or `podman`) and a `reason` (`permission_denied` or `unavailable`). A failed built-in `ps` probe excludes the engine from the detected list, unless the system already had it and its SSH target is unchanged, without affecting the SSH connection result. A missing CLI produces no warning.

## Health

| Method | Endpoint      | Description                                                                |
| ------ | ------------- | -------------------------------------------------------------------------- |
| GET    | `/api/health` | Health check. Loopback requests do not require auth; external requests do. |

## Auth

| Method | Endpoint                              | Description                                                                        |
| ------ | ------------------------------------- | ---------------------------------------------------------------------------------- |
| GET    | `/api/auth/status`                    | Auth state, setup status, and OIDC availability. `oidcAutoLogin` is `true` when the login page should redirect straight to the identity provider. |
| POST   | `/api/auth/setup`                     | Create the initial admin account.                                                  |
| POST   | `/api/auth/login`                     | Password login.                                                                    |
| POST   | `/api/auth/logout`                    | Clear the current session. SSO sessions may return a provider `redirectUrl`.       |
| GET    | `/api/auth/me`                        | Current user info.                                                                 |
| POST   | `/api/auth/change-password`           | Change the current user's password. The new password must differ from the current one. |
| POST   | `/api/auth/totp/setup`                | Start TOTP setup for the password-authenticated user.                             |
| POST   | `/api/auth/totp/enable`               | Verify a TOTP code and enable authenticator-code sign-in.                         |
| DELETE | `/api/auth/totp`                      | Disable TOTP after verifying `password` and `totpCode`.                            |
| POST   | `/api/auth/webauthn/register/options` | Start passkey registration.                                                        |
| POST   | `/api/auth/webauthn/register/verify`  | Complete passkey registration.                                                     |
| POST   | `/api/auth/webauthn/login/options`    | Start passkey login.                                                               |
| POST   | `/api/auth/webauthn/login/verify`     | Complete passkey login.                                                            |
| GET    | `/api/auth/oidc/login`                | Redirect to the configured OIDC provider.                                          |
| GET    | `/api/auth/oidc/callback`             | OIDC callback handler.                                                             |
| GET    | `/api/auth/oidc/link`                 | SSO link state of the current account, including an identity waiting for confirmation. |
| POST   | `/api/auth/oidc/link/start`           | Start linking an SSO identity from a password or passkey session. Returns the provider `redirectUrl`. The callback holds the identity without changing anything. |
| POST   | `/api/auth/oidc/link/confirm`         | Link the waiting identity after verifying `password` and, if enabled, `totpCode`. Merges a separate SSO account of the identity. Password or passkey session only. |
| DELETE | `/api/auth/oidc/link`                 | Unlink the SSO identity after verifying `password` and, if enabled, `totpCode`. Password or passkey session only. |
| POST   | `/api/auth/oidc/backchannel-logout`   | OpenID Connect Back-Channel Logout endpoint for the identity provider. Accepts a form-encoded `logout_token`, ends the matching dashboard sessions (`sid` takes precedence over `sub`; with both, the user's sessions without a stored `sid` end too), and returns `200`. Repeated issuer/`jti` notifications return `200` without ending sessions again. Invalid tokens, or requests while `oidc_backchannel_logout` is off (the default), return `400` with `error: "invalid_request"`. Needs no session or CSRF token. |

## Dashboard and Settings

| Method | Endpoint                           | Description                                                                   |
| ------ | ---------------------------------- | ----------------------------------------------------------------------------- |
| GET    | `/api/dashboard/stats`             | Summary statistics. `upToDate` leaves out systems with a package manager that was never checked. |
| GET    | `/api/dashboard/upgrade-batches/:id/progress` | Counts submitted system upgrades in the batch (`total`, `finished`, `failed`) and lists them (`systems`: `id`, `name`, `status`). Finished includes success, warning, failure, and cancellation. `startedAt` is when the batch started; `completedAt` is when its last upgrade ended, `null` until all have finished. Group scripts are counted separately from system upgrades and are excluded here. |
| GET    | `/api/dashboard/systems`           | Systems with dashboard status metadata, in dashboard order. Hidden systems are left out unless `?scope=all` is given. Credentials and host keys are never included, and `pkgManagerConfigs` (a JSON string) holds only the APT and DNF `defaultUpgradeMode`; `GET /api/systems/:id` has the full settings. Each system includes its `customLinks`, `autoremoveSupport`, and `pkgManagerCheckedAt`, as in `GET /api/systems/:id`. `connectionKey` names the machine that the connection settings lead to, for `autoremove-all` and `reboot-all`. |
| GET    | `/api/app-update`                  | Application update status.                                                    |
| GET    | `/api/settings`                    | Current settings and the signed-in user's `preferences`. `oidcAutoLoginActive` is `false` while `oidc_auto_login` lacks a configured OIDC provider or disabled password login. `watchtowerImage` is the image used for container updates. |
| PUT    | `/api/settings`                    | Update settings, including the `app_name` branding setting.                   |
| GET    | `/api/settings/public`             | Unauthenticated language and branding (name, logo URLs, colors, and font).    |
| GET    | `/api/settings/public/logo`        | Unauthenticated custom logo image; `404` when none is configured.             |
| GET    | `/api/settings/public/logo/dark`   | Unauthenticated dark mode logo image; `404` when none is configured.          |
| PUT    | `/api/settings/branding/logo`      | Upload a custom logo as `{ "dataUrl": "data:image/...;base64,..." }`.         |
| DELETE | `/api/settings/branding/logo`      | Restore the default logo.                                                     |
| PUT    | `/api/settings/branding/logo/dark` | Upload a logo used while the dark theme is active, as `{ "dataUrl": "..." }`. |
| DELETE | `/api/settings/branding/logo/dark` | Remove the dark mode logo so the main logo is used in both themes.            |
| PUT    | `/api/settings/branding/theme`     | Set the colors as `{ "theme": { "light": {...}, "dark": {...} } }`.           |
| PUT    | `/api/settings/branding/font`      | Set the interface font for everyone as `{ "font": "inter" }`.                 |
| POST   | `/api/settings/backup`             | Download a backup of the whole dashboard, encrypted with `{ "password": "..." }`. |
| GET    | `/api/settings/backup/restore`     | The uploaded backup waiting for the next start, as `{ "pending": {...} }`, or `{ "pending": null }`. |
| POST   | `/api/settings/backup/restore`     | Upload a backup as a multipart form with `file` and `password`. It is decrypted and checked now. |
| PUT    | `/api/settings/backup/restore`     | Choose the parts to restore at the next start, as `{ "parts": [...] }`.     |
| POST   | `/api/settings/backup/restore/apply` | Restart now to restore the backup whose parts are chosen; `202`.            |
| DELETE | `/api/settings/backup/restore`     | Cancel the restore waiting for the next start.                                |

`GET /api/settings` also returns `managedSettings`, which maps each setting
pinned by an environment variable to that variable's name (for example
`{ "oidc_issuer": "LUDASH_OIDC_ISSUER" }`), and `passwordLoginFallback`, which
is `true` while password login was set to disabled but stays enabled because
neither OIDC nor a passkey of an enabled administrator is configured. Read-only
users get neither, and the sign-in settings (`disable_password_login` and the
`oidc_*` keys) are left out for them. Managed settings report their
effective value. A `PUT /api/settings` that includes a managed key is rejected
with `409` and `{ "code": "MANAGED_BY_CONFIG", "keys": [...] }`, and nothing in
that request is saved.

Custom logos may be PNG, JPEG, GIF, WebP, or SVG images up to 512 KB. The
image type is detected from the file content, and SVG logos are served with a
sandboxed Content Security Policy. Like all `/api/settings` management
endpoints, the branding endpoints are not available to API tokens.

`branding` in `GET /api/settings/public` is
`{ "appName", "logoUrl", "logoDarkUrl", "theme", "font" }`. `logoUrl` is `null`
when the default logo is used, and `logoDarkUrl` is `null` when no dark mode logo is
set. The dark mode logo only replaces the logo in the UI; the favicon,
notifications, and the Telegram bot photo keep using the main logo.

`theme` has a `light` and a `dark` entry, each with an `accent`, a `neutral`,
and a `sidebar` value, for example
`{ "light": { "accent": "#e11d48", "neutral": "zinc", "sidebar": "light" }, "dark": { "accent": null, "neutral": null, "sidebar": null } }`.
`accent` is a `#rrggbb` (or `#rgb`) color from which the full accent palette is
generated, and `neutral` is one of `slate`, `gray`, `zinc`, `neutral`, or
`stone`. `null` uses the default; in `dark`, `null` uses the `light` setting
instead. `sidebar` is `light` or a `#rrggbb` (or `#rgb`) background color;
`null` keeps the default dark sidebar in either mode. Sending all values as
`null` restores the default colors.

`font` is `system` (default, the fonts installed on each device), `auto` (a font
matching each user's interface language), `inter`, `ibm-plex-sans`,
`ibm-plex-sans-jp`, `ibm-plex-sans-arabic`, `ibm-plex-sans-devanagari`, or
`noto-sans-sc`. It applies to everyone, including the sign-in and setup pages.
All fonts are served by the dashboard itself.

The backup endpoints are for administrators only; read-only users and API
tokens get `403`. A backup is encrypted with AES-256-GCM, with a key derived
from its password with scrypt; the password must be at least 8 characters
(`400` with `code: "weak_password"` otherwise). Inside is a consistent copy of
the SQLite database and the key its secrets are encrypted with, so a backup can
be restored on another instance: the secrets are encrypted again with that
instance's `LUDASH_ENCRYPTION_KEY`.

`POST /api/settings/backup/restore` accepts up to 256 MiB. It returns
`{ "pending": { "stagedAt", "summary", "parts": null } }`, where `summary` is
`{ "createdAt", "appVersion", "counts": { "systems", "groups", "credentials", "schedules", "notifications", "scripts", "users" } }`.
A file that cannot be restored is rejected with `400` and a `code`:
`invalid_archive` (not a backup), `wrong_password` (wrong password, or a
damaged file), or `invalid_database` (the database in it is damaged).

`parts` in `PUT /api/settings/backup/restore` are some of `systems` (with
groups, credentials, and update history), `schedules`, `notifications`,
`scripts`, `users` (with passkeys and API tokens), and `settings`. Each one
replaces the same part of the dashboard at the next start; the others are kept.
Restored schedules and notifications are linked to the current systems with
the same name, host, and port when `systems` is not restored. Restoring
`users` signs everyone out. An upload whose parts are never chosen is discarded
at the next start.

`POST /api/settings/backup/restore/apply` restores without waiting for the
next start: the dashboard stops its background work, closes the database,
restores, and starts again in the same process. Meanwhile every `/api` request,
`/api/health` included, is answered with `503` and `code: "restoring"`.
`GET /api/settings/backup/restore` also returns `lastRestore`, how the last
restore since the dashboard started went:
`{ "status": "restored", "finishedAt", "parts" }`, `{ "status": "failed", "finishedAt", "error" }`, or `null`.

`GET /api/app-update` is available to all API tokens. It
returns the current version and branch, the latest remote version, whether an
update is available, and release/repository URLs when available.

## Systems

| Method | Endpoint                                           | Description                                                                                                                   |
| ------ | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/systems`                                     | List systems with update counts, `autoremoveSupport`, and `pkgManagerCheckedAt`, in dashboard order. Supports `?scope=visible`.                                            |
| GET    | `/api/systems/:id`                                 | System detail with updates, installed packages, issues, history, and command reference. For container updates, `currentVersion` and `newVersion` are image IDs, and `currentVersionLabel` and `newVersionLabel` the versions or shortened digests to show. With `?installedPackages=0` the installed packages are left out; `system.installedPackagesVersion` changes whenever they do, so a client can fetch them from `GET /api/systems/:id/installed-packages` only then. `system.customLinks` lists the custom links the system offers as `{ id, name, description, url }`, with the system's values filled into `url`. It is empty while the `custom_links_enabled` setting is `"false"`. `system.pkgManagerCheckedAt` maps each active package manager to the time of its last check in UTC, or `null` if it was never checked. |
| GET    | `/api/systems/:id/installed-packages`              | `{ installedPackages, version }`: the system's installed packages and their `installedPackagesVersion`. For containers, `currentVersion` is the version label or shortened digest of the image, and `repository` is the image reference. |
| POST   | `/api/systems`                                     | Add a system and start its first update check. Send `checkForUpdates: false` to leave the check for later, e.g. to start it yourself. `scriptOverrides` sets the system's script overrides, and `customLinks` its custom links, with the same value as the body of `PUT /api/systems/:id/custom-links`. Send `dashboardGroupId` to add the system to the end of a dashboard group instead of **Ungrouped**. API tokens need `systems:add`, and also `systems:organize` to set a group. |
| PUT    | `/api/systems/reorder`                             | Deprecated: still accepted, but the order it stores is no longer used. Use the dashboard group endpoints to change the order. |
| PUT    | `/api/systems/:id`                                 | Update system configuration. A package manager setting left out keeps its value. Turning a package manager off also removes the system's script overrides for it, including any sent in the same request, except with an API token. `scriptOverrides` replaces all of the system's script overrides, while `scriptOverrideChanges` changes only those it names, as in `PUT /api/systems/:id/script-overrides`. `customLinks` takes the body of `PUT /api/systems/:id/custom-links`. If any of these is invalid, nothing in the request is saved. `removedPkgManagers` works as in `PUT /api/systems/:id/package-managers`, but not with an API token. API tokens need `systems:edit`. |
| PUT    | `/api/systems/:id/upgrade-mode`                    | Toggle the system's default full-upgrade/aggressive upgrade behavior where supported.                                         |
| PUT    | `/api/systems/:id/update-priority`                 | Set the system's Upgrade All priority (0–99) within its dashboard group.                                                       |
| PUT    | `/api/systems/:id/upgrade-all-exclusion`           | Set whether a system is preselected for Upgrade All by default (using the inverse `excluded` flag).                            |
| POST   | `/api/systems/test-connection`                     | Test SSH connectivity, host-key trust, and package-manager detection for a proposed config. Detection uses the saved settings of the system given as `systemId`; an optional `pkgManagerConfigs` replaces them without saving anything, and is not available to API tokens. For a system or an address that is not saved yet, send the `validatedConfigToken` of an earlier test of the same connection to keep the host key approved there; otherwise it has to be approved again. API tokens need `systems:add` or `systems:edit`. Testing an existing system, or approving the key of one that serves as jump host, needs `systems:edit`. |
| POST   | `/api/systems/:id/reboot`                          | Reboot a system. Returns `409` while the system waits for its turn in `reboot-all`.                                           |
| POST   | `/api/systems/:id/dismiss-needs-reboot`            | Dismiss a stale reboot-needed indicator.                                                                                      |
| PUT    | `/api/systems/:id/service-restart`                 | Turn service restart detection on or off with `{ enabled: boolean }` (default off; also `serviceRestartEnabled` when creating or updating the system). Turning it off discards the last scan. Set `serviceRestartNeedrestart: true` when creating or updating the system to also run `needrestart -b -m a` as root on each scan (default off; only for hosts whose needrestart has all current vendor security updates); turning it off, or changing the system's SSH target, turns it off and removes the services only it reported; services only it reports carry `needrestartOnly: true`, a kernel or CPU microcode update it reports also sets `needsReboot` and adds `needrestartReboot` (`kernel` and/or `microcode`, each `{ current, expected }`) to the scan, and the scan's `needrestart` field reports `ok`, `partial`, `not_started` (sudo refused it, or it failed while starting), `missing`, or `failed`. API tokens need `systems:edit`. |
| POST   | `/api/systems/:id/dismiss-service-restart-banner`  | Dismiss the notice that offers service restart detection on this system. The `show_service_restart_banner` setting hides it on every system. |
| POST   | `/api/systems/:id/dismiss-service-restart-warning` | Dismiss the warning about an incomplete service-restart scan with `{ problem }`: `denied` (sudo refused it), `partial` (no root or sudo), or `unsupported` (the scan could not run). A scan that reports anything else shows warnings again. API tokens need `systems:organize`. |
| POST   | `/api/systems/:id/restart-services`                | Restart services with `{ services: string[] }` (at most 50). Requires service restart detection on the system. Only services in the system's latest `serviceRestartInfo` scan are accepted; others return `400`. Returns `{ status, message, restarted, failed }`; `status` is `warning` when only some restarted. |
| PUT    | `/api/systems/:id/service-restart-skip-patterns`   | Set the services that are listed but not preselected or counted, with `{ patterns: string[] }` (`*` and `?` wildcards, at most 100), or `{ patterns: null }` for the defaults. API tokens need `systems:edit`. |
| POST   | `/api/systems/:id/dismiss-post-upgrade-pending`    | Dismiss the warning about a post-upgrade script that did not finish. API tokens need `systems:organize`.                      |
| POST   | `/api/systems/:id/dismiss-root-user-banner`        | Dismiss the root-user info banner.                                                                                            |
| POST   | `/api/systems/:id/dismiss-os-lifecycle-warning`    | Dismiss the current OS lifecycle warning snapshot.                                                                            |
| POST   | `/api/systems/:id/revoke-host-key`                 | Clear the stored trusted host key.                                                                                            |
| GET    | `/api/systems/:id/custom-links`                    | Every custom link's ID as `linkIds`, in the order the system lists them, and `ownOrder`: whether that is the system's own order or the order of `GET /api/custom-links`. |
| PUT    | `/api/systems/:id/custom-links`                    | Choose the custom links the system offers with `{ linkIds: number[], order?: number[] \| null }`, replacing its earlier choices. `order` gives the system its own order of the links, which may name links it does not offer; links it leaves out, such as ones added later, go last. `null` makes the system follow the Custom links order again, and leaving `order` out keeps the order the system has. Starred links are offered on every system whether or not they are in the list. Returns `{ customLinks }` as in the system detail (empty while custom links are turned off; the choices are still saved), or `400` for an unknown link. API tokens need `systems:edit`. |
| PUT    | `/api/systems/:id/script-overrides`                | Update per-system script overrides; those left out stay. A value is a script ID, or `null` or `""` to remove the override. If any override in the request is invalid, none is changed and the route returns `400`. Set `system/pre_upgrade` or `system/post_upgrade` to `"none"` to opt out of a default script. API tokens cannot use this route. |
| PUT    | `/api/systems/:id/package-managers`                | Update the system's package manager settings with `{ disabledPkgManagers?, detectedPkgManagers?, detectionRevision?, redetectPkgManagers?, pkgManagerConfigs?, pkgManagerSecretRefs?, removedPkgManagers?, scriptOverrideChanges?, customLinks? }`, which take the same values as in `PUT /api/systems/:id`; a field left out keeps its value. `detectedPkgManagers` replaces the detected list, usually with the result of `POST /api/systems/:id/detect-package-managers`; unknown managers are dropped and an empty list is kept. Send that result's `detectionRevision` with it. A list saved with the current revision clears a pending re-detection; one saved with an older revision, or none, marks the system so its next check detects again, because a detection script may have changed or a newer list may have been stored since. `redetectPkgManagers: true` marks it in any case, with or without a list. Turning a package manager off also removes the system's script overrides for it. `removedPkgManagers` lists managers to forget, typically ones no longer detected: their settings, secret assignments, disabled mark and script overrides are all dropped, whether they come from the request or are stored. API tokens cannot use this route. |
| POST   | `/api/systems/:id/detect-package-managers`         | Run package manager detection on the system again, using the system's saved settings and detection script overrides. An optional `{ pkgManagerConfigs }` body previews replacement settings. Returns `{ detected: string[], detectionRevision: string }` with optional `detectionWarnings` for inaccessible container engines. Nothing is saved; send the list as `detectedPkgManagers` to `PUT /api/systems/:id/package-managers` to keep it. Returns `502` when the system cannot be reached, or with `unanswered` listing the package managers whose detection did not finish, as an incomplete result must not be saved. API tokens cannot use this route. |
| DELETE | `/api/systems/:id`                                 | Remove a system. API tokens need `systems:remove`. Returns `409` while an upgrade or group script on it is queued or running, while its upgrade finished but its group's post-upgrade script in the same batch has not run yet, or while it runs a group post-upgrade script that has not finished, including one that runs on each system of its group and is still owed to it. |
| GET    | `/api/systems/:id/sudoers-preview`                 | Generate least-privilege sudoers setup instructions. Limited to 20 requests per minute per client and system (`429`).         |
| GET    | `/api/systems/:id/repository-sources`              | Read the repository source files of the active package managers over SSH (credentials masked). Each file includes `sha256`, `editable`, and `editBlockedReason`; returns `502` when the host cannot be read. Limited to 20 requests per minute per client and system (`429`). |
| GET    | `/api/systems/:id/package-info?pkgManager=&package=` | Read one package's details live over SSH: `{ pkgManager, packageName, details: { summary, description, homepage, license, maintainer, version, architecture, installedSize, downloadSize, repository }, raw, fetchedAt }`. Runs the manager's `package_info` script: the built-in lookup, a per-system override, or a custom manager's script. The script never runs `sudo`, so it needs no sudoers rule; for custom managers `details` is empty and `raw` holds the output. Results are cached for 15 minutes (`refresh=1` reads again). Returns `400` for an invalid package name, `404` when the manager is not active or knows no such package, `422` for managers without a `package_info` script, `429` when too many lookups run for the system or a client sends more than 60 a minute, and `502` when the host cannot be read. |
| PUT    | `/api/systems/:id/repository-sources`              | Replace one repository source file with `{ path, content, baseSha256, dryRun? }`. Requires **Allow repository source editing** on the system (`repositorySourceEditingEnabled` when creating or updating the system, default off); not available to API tokens. `dryRun` returns the diff without writing. Returns `409` when the file changed on the host or an operation is running, `400` with `line` for invalid syntax. |
| GET    | `/api/systems/:id/updates`                         | Cached updates for a system.                                                                                                  |
| GET    | `/api/systems/:id/history`                         | Activity/history records for a system.                                                                                        |
| POST   | `/api/systems/:id/hidden-updates`                  | Hide one visible update from counts and dashboards.                                                                           |
| DELETE | `/api/systems/:id/hidden-updates/:hiddenUpdateId`  | Unhide an update.                                                                                                             |
| POST   | `/api/systems/:id/package-issues/:issueId/dismiss` | Dismiss a visible package-manager issue.                                                                                      |

API tokens get `403` when `POST /api/systems` or `PUT /api/systems/:id` includes
`scriptOverrides`, `scriptOverrideChanges`, `customLinks`, `pkgManagerConfigs`, `removedPkgManagers` (only used by `PUT`),
or `repositorySourceEditingEnabled`. Omit these fields from the body, including when sending back a `GET` response.
To choose a system's custom links with a token, use `PUT /api/systems/:id/custom-links`.

`POST /api/systems` and `PUT /api/systems/:id` accept `readOnly` (boolean, default
`false`; returned as `readOnly: 0 | 1`). On a read-only system, every route that
changes the host returns `409` with `{ "error": "...", "readOnly": true }` before
starting a job: upgrade, full upgrade, selected-package upgrades, autoremove,
reboot, service restarts, repository source edits, package-issue repairs,
post-upgrade scripts, and custom actions. Upgrade All batches that include it are
rejected with `400`, and `autoremove-all` and `reboot-all` report it as failed. Checks, package details, and reading repository sources keep
working. API tokens may set `readOnly: true`, but get `403` for `readOnly: false`
on a system that is read-only.

A config entry left out of `pkgManagerConfigs` uses the entry's default value when
a script runs, so it follows later changes to that default. The dashboard stores
only values that differ from the default.

`POST /api/systems` and `PUT /api/systems/:id` accept `pkgManagerSecretRefs`, which
assigns credentials by ID. Secret config entries such as
`{ "deb-get": { "githubToken": 12 } }` require a credential of kind `secret`.
For Watchtower, use `{ "docker": { "registry:docker.io": 7, "registry:ghcr.io": 8 }, "podman": { "registry:mirror.local:5000": 9 } }`.
Each `registry:` key takes a lowercase host with an optional port and a
`usernamePassword` credential ID, or a `secret` one that holds only an access token. A secret is sent
with the username `token` and is rejected for Docker Hub, which needs the account name. API tokens get `403` for `registry:` keys, also when sending back a
`GET` response. Registry assignments stay as they are when a token updates a system,
and are not copied when it duplicates one with `sourceSystemId`.
Send `{}` to clear all other assignments, or with a login session all of them. Omit
the field to keep the current ones. Plaintext values for secret entries are rejected in
`pkgManagerConfigs`. System responses include `pkgManagerSecretRefs` as
credential IDs only.

Docker and Podman each accept the boolean `watchtowerEnabled` in `pkgManagerConfigs`. It defaults to `false` for inventory only. For example, `"pkgManagerConfigs": {"docker": {"watchtowerEnabled": true}}` enables on-demand image checks and upgrades for Docker. Both also accept the boolean `watchtowerIncludeStopped`, which defaults to `false`. If it is `true`, checks and upgrades also cover created and exited containers, which stay stopped. `watchtowerMinImageAgeHours` is a whole number from 0 to 87600. Updates whose image was built fewer hours ago are not offered or installed. If it is omitted or `0`, there is no minimum, and `0` is not stored. The string `watchtowerArgs` holds [additional Watchtower options](README.md#container-updates), such as `"--cleanup --stop-timeout 1m"`. If it is omitted, the default from the Scripts page applies, and `""` turns that default off. See [Docker and Podman](README.md#docker-and-podman).

For pkg, `"pkgManagerConfigs": {"pkg": {"allowPfSenseFirmwareUpgrade": true}}` allows firmware upgrades on pfSense. It defaults to `false`. See [FreeBSD and pfSense](README.md#freebsd-and-pfsense).

## Dashboard Groups

| Method | Endpoint                                  | Description                                                        |
| ------ | ----------------------------------------- | ------------------------------------------------------------------ |
| GET    | `/api/systems/dashboard-groups`           | Return dashboard groups plus the saved Ungrouped position and update priority. |
| POST   | `/api/systems/dashboard-groups`           | Create a dashboard organization group.                            |
| PUT    | `/api/systems/dashboard-groups/reorder`  | Reorder with `{ groupKeys: [number..., "ungrouped"] }`; every group and Ungrouped must appear exactly once. |
| PUT    | `/api/systems/dashboard-groups/systems`  | Assign systems to groups and persist their dashboard card order.  |
| PUT    | `/api/systems/dashboard-groups/update-priority` | Set a saved group or Ungrouped upgrade priority (0–99) with `{ groupId: number | null, updatePriority: integer }`; lower priorities run first and equal priorities run in parallel. |
| PUT    | `/api/systems/dashboard-groups/:id`      | Rename a dashboard organization group with `{ name, color? }`. `color` is `null` (no color), one of `red`, `orange`, `amber`, `green`, `teal`, `sky`, `blue`, `violet`, `pink`, `slate`, or a custom `#rrggbb` hex color (stored in lower case); leaving it out keeps the current color, and groups list it as `color`. Changing the name returns `409` while a batch still has work for the group or its post-upgrade script is pending, since its scripts get the group name as `LUDASH_GROUP_NAME`; changing only the color is always allowed. |
| DELETE | `/api/systems/dashboard-groups/:id`      | Delete a group and move its systems to Ungrouped. Returns `409` while a batch still has work for the group. |
| PUT    | `/api/systems/dashboard-groups/:id/scripts` | Set the group's scripts with `{ preUpgrade, postUpgrade }`, each `null`, `{ scriptId, systemId }`, or `{ scriptId, allSystems: true }`: a custom **Pre-upgrade** or **Post-upgrade** script, and either the non-read-only system it runs on or, with `allSystems`, each of the group's systems that a batch upgrades, in parallel. Batches run them before and after the group's upgrades. Groups list the choice as `preUpgradeAllSystems` and `postUpgradeAllSystems` (`1` or `0`), with a `null` system ID when it is `1`. Switching the post-upgrade script to another script or target returns `400` while its warning is shown or a batch of the group is queued or running. Not available to API tokens. |
| POST   | `/api/systems/dashboard-groups/:id/dismiss-post-upgrade-pending` | Clear the warning that the group's post-upgrade script did not finish. |

## Updates and Jobs

Long-running update routes usually return a job ID. Poll `GET /api/jobs/:id` for status until it returns `done` or `failed`.

| Method | Endpoint                                         | Description                                                         |
| ------ | ------------------------------------------------ | ------------------------------------------------------------------- |
| GET    | `/api/jobs/:id`                                  | Poll background job status. Completed/failed jobs are kept briefly. |
| POST   | `/api/systems/:id/check`                         | Check one system for updates.                                       |
| POST   | `/api/systems/:id/cancel`                        | Request cancellation of the running operation on a system.          |
| POST   | `/api/systems/:id/package-issues/:issueId/solve` | Run the repair action for a package-manager issue.                  |
| POST   | `/api/systems/check-all`                         | Check all systems in the background.                                |
| POST   | `/api/systems/upgrade-all`                       | Queue an Upgrade All batch with `{ items: [{ systemId, defaultUpgradeModeOverride?, excludedPackages?, pkgManager? }], fullUpgrade? }`. `fullUpgrade: true` runs a full upgrade, as `POST /api/systems/:id/full-upgrade` does; package managers without one upgrade normally. `defaultUpgradeModeOverride` is `standard` or `aggressive`. `excludedPackages` (`[{ pkgManager, packageName }]`) leaves out single updates: that manager then upgrades its remaining packages by name. `pkgManager` (such as `apt`) upgrades only the packages of that manager. Returns `400` when a system has no updates left or its manager has no command to upgrade selected packages. |
| POST   | `/api/systems/autoremove-all`                    | Remove unused packages on several systems with `{ systemIds: [number...], connectionKeys? }`. `connectionKeys` (`{ [systemId]: connectionKey }`, with the keys from `GET /api/dashboard/systems` for every listed system) reports a system as `failed` without touching it when its connection settings or those of its jump host changed since. The job's result is `{ results: [{ systemId, status, output }] }` with `status` `success`, `warning`, `failed`, or `cancelled`. Systems that are busy, read-only, or without autoremove support are reported as `failed`. |
| POST   | `/api/systems/reboot-all`                        | Reboot several systems with `{ systemIds: [number...], connectionKeys? }`, with `connectionKeys` as for `autoremove-all`, in the order of their group and system priorities as for Upgrade All. Each priority waits until the systems before it are back online, so the job can take long. Among equal priorities, jump hosts go after the systems behind them. A system that waits for its turn shows as a queued reboot, and other reboots of it are refused. It is reported as `failed` without a reboot when the connection settings of it or its jump host change meanwhile. A system that is not back after 10 minutes is reported as `warning`, and the later system priorities of its group as `cancelled`. Several requests and reboot schedules can run at once, but a system waits while another run restarts one with a different priority in its group, its jump host, or a system behind it. `success` means that the system restarted and is back online. The job's result has the same form as for `autoremove-all`. |
| POST   | `/api/systems/:id/upgrade`                       | Upgrade all visible packages on a system. An optional `{ pkgManager }` (such as `apt`) upgrades only the packages of that manager. |
| POST   | `/api/systems/:id/full-upgrade`                  | Full/dist upgrade on a supported system.                            |
| POST   | `/api/systems/:id/autoremove`                    | Remove unused packages or runtimes on a supported system.           |
| POST   | `/api/systems/:id/upgrade-packages`              | Upgrade one or more selected visible packages on a system with `{ packageNames, pkgManager? }`. `pkgManager` (such as `apt`) limits the names to that manager. Returns 400 for packages pinned or held on an APK, Pacman, Flatpak, Snap, or deb-get host. |
| POST   | `/api/systems/:id/post-upgrade-script/run`       | Run a post-upgrade script that did not finish. Returns `409` while an operation is queued or running. |
| POST   | `/api/systems/dashboard-groups/:id/post-upgrade-script/run` | Run a group's post-upgrade script on its system, for example after it failed in a batch. A script that runs on each system runs on the systems it is still owed to, or on the group's non-read-only systems when none are recorded; the response lists them in `systemIds`. `LUDASH_GROUP_SYSTEMS` holds the group's `postUpgradePendingSystems`: the systems of the batches that left the script pending, under the names those batches started with. It runs as a batch of its own, so it resumes after a dashboard restart and later batches of the group wait for it. Success also clears `upgradeUnknownSystems` (`[{ systemId, name }]`), the systems whose upgrade may still be running, which hold back the post-upgrade script of later batches; confirm those upgrades have ended before calling it. Returns `409` while a batch still upgrades the group, the script is already running, an operation is queued or running on a system it runs on, or such a system is read-only. |
| POST   | `/api/systems/:id/custom-actions/:actionId/run`  | Run a custom action the system offers. `:actionId` is the number of the custom script (`custom:<actionId>`); the system detail response lists the offered actions in `system.customActions`. Returns `404` when the system does not offer the action and `409` while an operation is queued or running. |
| POST   | `/api/systems/:id/upgrade/:packageName`          | Compatibility alias for upgrading one selected package.             |
| POST   | `/api/cache/refresh`                             | Re-check all systems, or only some with `{ systemIds: [number...] }`. Any other non-empty body returns `400`. Known updates stay until each check finishes. |

## Notifications

| Method | Endpoint                                                | Description                                                                   |
| ------ | ------------------------------------------------------- | ----------------------------------------------------------------------------- |
| GET    | `/api/notifications`                                    | List all notification channels.                                               |
| PUT    | `/api/notifications/reorder`                            | Reorder notification channels.                                                |
| GET    | `/api/notifications/:id`                                | Get a notification channel.                                                   |
| POST   | `/api/notifications`                                    | Create a notification channel.                                                |
| PUT    | `/api/notifications/:id`                                | Update a notification channel.                                                |
| DELETE | `/api/notifications/:id`                                | Delete a notification channel.                                                |
| POST   | `/api/notifications/:id/reset-update-dedupe`            | Reset update notification deduplication for a channel.                        |
| POST   | `/api/notifications/test`                               | Test a notification config inline before saving.                              |
| POST   | `/api/notifications/:id/test`                           | Send a test notification for a saved channel.                                 |

Email channels accept an optional `config.emailSubjectPrefix` string, for example
`"[LINUX-UPDATE]"`. It is prepended to every email subject with a separating space,
including test emails and scheduled digests. Surrounding whitespace is trimmed;
an omitted, empty, or whitespace-only prefix leaves the subject unchanged.

Email channels also accept an optional `config.emailFormat`: `"html"` (default) sends
an HTML body with a plain-text alternative, and `"text"` sends plain text only, with
the dashboard or release link appended to the message.

Telegram channels accept `config.chatId` and `config.chatDisplayName`, and send with the bot
from the [Telegram settings](#telegram). They return a read-only `config.botStatus`, as described
there. Channels from earlier versions may still have a bot of their own in
`config.telegramBotToken`. It cannot be set to a new value, only kept or removed.

MQTT channels accept `config.topic` and `config.retainEvents`. They use the broker from the
[MQTT settings](#mqtt).

## Telegram

Administrators only; read-only users and API tokens get `403`.

| Method | Endpoint                          | Description                                                                     |
| ------ | --------------------------------- | ------------------------------------------------------------------------------- |
| GET    | `/api/telegram/settings`          | Bot, status, and command settings. The token is never returned.                 |
| PUT    | `/api/telegram/settings`          | Change `enabled`, `botToken`, `commandsEnabled`, `upgradesEnabled`, or `accessDays`. Omitted fields stay as they are. |
| POST   | `/api/telegram/chats/connect`     | Create a one-time link to find the chat for a notification. Returns `{ id, url, expiresAt }`. |
| GET    | `/api/telegram/chats/connect/:id` | `status` is `waiting`, `found` (with the `account` that pressed Start), or `expired`. |
| DELETE | `/api/telegram/chats/connect/:id` | Discard the link.                                                               |

`botToken` is checked with Telegram before it is saved; an empty string removes the bot.
While `enabled` is `false`, nothing is sent or received through Telegram, not even by the own bots of
channels from earlier versions, but everything stays set up. Removing the bot does not change it.
`accessDays` is the number of days without dashboard use after which a connection pauses,
or `null` for no limit.

`botStatus` is `"ok"`, `"not-configured"`, `"disabled"` (Telegram is turned off), `"invalid-token"`
(Telegram rejected the token; the bot is not used), `"conflict"` (another app or instance polls the
same bot), `"unreachable"`, or `null` until the bot was checked. `"conflict"` and `"unreachable"` are
retried automatically.

## MQTT

Administrators only; read-only users and API tokens get `403`.

| Method | Endpoint         | Description                                                                                                                         |
| ------ | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/api/mqtt`      | `{ connection, publishing, homeAssistant }`, each `null` until it is set up. The password is never returned, only `passwordStored`. |
| PUT    | `/api/mqtt`      | Set up `connection`, `publishing`, and `homeAssistant`. Without one of the last two, its settings stay as they are.                 |
| PATCH  | `/api/mqtt`      | Turn MQTT off or on with `enabled`. Everything stays set up, but the broker is not used while it is off.                            |
| DELETE | `/api/mqtt`      | Remove the connection and all of these settings, and everything that was published about systems from the broker.                   |
| POST   | `/api/mqtt/test` | Try a connection without saving it. Without `password`, it uses the stored one.                                                     |

Send all fields of what you change. Only `password` can be left out, which keeps the stored one; an
empty one removes it. `PUT`, `PATCH`, and `DELETE` return the same as `GET`, where `connection` also
says whether MQTT is `enabled`. `PUT` does not change that.

- **`connection`**: `url` (`mqtt://`, `mqtts://`, `ws://`, or `wss://`, without a login), `username`,
  `password`, `clientId`, `keepaliveSeconds`, `connectTimeoutMs`, and `qos` (`0` or `1`).
- **`publishing`**: `enabled`, `baseTopic`, `systemIds` (`null` for all), `publishApp`,
  `publishPackages`, `publishConnectionDetails`, `commandsEnabled`, and `payloadInstall`, the message
  that installs updates. Turning it off removes everything from the broker. `GET` also returns
  `commandTopic`, where to send that message, with `<ID>` in place of the system ID.
- **`homeAssistant`**: `enabled`, `name`, and `discoveryPrefix`. It needs `publishing`, so turn both
  off together; otherwise the request returns `400`. Turning it off alone removes only the entities.

## Schedules

| Method | Endpoint                 | Description        |
| ------ | ------------------------ | ------------------ |
| GET    | `/api/schedules`         | List schedules.    |
| PUT    | `/api/schedules/reorder` | Reorder schedules. |
| GET    | `/api/schedules/:id`     | Get a schedule.    |
| POST   | `/api/schedules`         | Create a schedule. |
| PUT    | `/api/schedules/:id`     | Update a schedule. |
| DELETE | `/api/schedules/:id`     | Delete a schedule. |

Schedule `type` can be `refresh`, `update`, `autoremove`, `reboot`,
`custom_action`, or `notification_digest`. All schedule types use `config.cron`. System-targeted
schedules accept `systemIds: null` for all systems or an array of system IDs.
`update` schedules accept an optional `config.pkgManagers`, a non-empty array of
package manager names such as `["apt", "flatpak"]`. Only the updates of those are
installed, while the refresh before still covers all package managers. Leave it out
or send `null` for all of them.
`autoremove` and `refresh` schedules accept `config.pkgManagers` as well. An
`autoremove` schedule then only removes unused packages of those and skips systems
where none of them supports it. A `refresh` schedule only checks those, applies
`cacheDurationHours` to them alone, and keeps the results of the others.
`reboot` schedules accept an optional `config.onlyIfRequired` boolean; when
`true`, scoped systems are refreshed first and only those that still report a
pending reboot are rebooted. Systems are rebooted in the order of their group
and system priorities, as with `POST /api/systems/reboot-all`, after upgrade
batches have finished with their groups. A `reboot` schedule that is due again
while its last run has not finished is skipped.
Schedules are returned with `configUnreadable: true` when their stored configuration
is damaged. `config` then holds stand-in values. Until a new `config` is sent, runs
fail without doing anything, except that `refresh` schedules still check for updates,
and no notification channel can be assigned to the schedule.
`custom_action` schedules require `config.scriptId`, the ID of a custom script
with the `custom_action` operation, such as `"custom:7"`. They run the action on
the scoped systems that offer it and skip the others.

## Scripts

| Method | Endpoint                                     | Description                                                                                     |
| ------ | -------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| GET    | `/api/scripts`                               | List built-in and custom scripts, package-manager definitions, and placeholder help. `standardScripts` maps each operation key, such as `apt/check_updates`, to the script a system without an override runs, or `null` where that is nothing. |
| POST   | `/api/scripts`                               | Create a custom script. When it is created as the default, `systemsKeepingOwnChoice` lists the systems whose override keeps them on another script, or on none. |
| PUT    | `/api/scripts/:id`                           | Update a custom script. When the update makes it the default, the response includes `systemsKeepingOwnChoice`, as for `POST /api/scripts`. |
| POST   | `/api/scripts/:id/switch-systems-to-default` | Switch eligible overrides to the default. Pass `{ systemIds: number[] }` to limit the change to the systems shown for confirmation. Omitting the body switches all eligible systems. Returns `{ updated }`, or `400` if the script is no longer the default. |
| DELETE | `/api/scripts/:id`                           | Delete an unused custom script.                                                                 |
| POST   | `/api/scripts/package-managers`              | Create a custom package-manager definition.                                                     |
| GET    | `/api/scripts/package-managers/:name/export` | Export a custom package-manager bundle.                                                         |
| POST   | `/api/scripts/package-managers/import`       | Import a custom package-manager bundle. Add `?replace=true` to replace a custom manager with the same key. |
| PUT    | `/api/scripts/package-managers/:name`        | Update package-manager metadata, parser settings, and custom config entries.                    |
| PUT    | `/api/scripts/package-managers/:name/enabled` | Turn a built-in or custom package manager on or off for all systems with `{ "enabled": boolean }`. Off, no system detects, checks, or upgrades it, `detectedPkgManagers` leaves it out, and its cached updates are discarded; scripts and system settings stay. A running upgrade, check, or detection finishes its current command and starts no other for it; upgrades and checks also skip the rest if it is turned on again meanwhile. A queued upgrade covers only the managers that had updates when it was queued, and fails without running anything once none of those updates are left. With `dnf` off and `yum` on, detection runs one built-in command on hosts with YUM, to leave out those where YUM is DNF. On again, every system detects its package managers at its next check. Returns `{ manager }`, or `404` for an unknown manager. `GET /api/scripts` reports the state as `enabled` on each package manager. |
| DELETE | `/api/scripts/package-managers/:name`        | Delete an unused custom package-manager definition. Optional body: `{ "deleteScripts": true }`. |
| POST   | `/api/scripts/validate-parser`               | Test custom parser settings against sample command output.                                      |
| POST   | `/api/scripts/format`                        | Format a shell command for display/editing.                                                     |

Scripts accept an optional `outputRules` array. Each rule has `outcome` (`success`, `warning`, or `failed`) and at least one of `exitCodes` (numbers from 0 to 255), `match`, or `notMatch` (regular expressions). `message` is optional. `step` limits a rule to one step, by label or zero-based position, and is only accepted for `check_updates`, `list_installed_packages`, `repair_issue`, `pre_upgrade`, `post_upgrade`, and `custom_action`. `detect`, `package_info`, `system_info`, `reboot`, and `restart_services` scripts do not accept rules. A script holds at most 20 rules, and responses always include `outputRules`. See [Output rules](README.md#output-rules).

Scripts with the `custom_action` operation are offered in the system menu. A
system offers one when its `scriptOverrides` map `system/custom_action/<id>` to
`custom:<id>`, or when the script has `isDefault: true`, which offers it on every
system. Mapping the key to `"none"` turns an `isDefault` action off for that
system. Unlike other operations, any number of custom actions can have
`isDefault: true`. See [Custom actions](README.md#custom-actions).

Which package managers a system has is detected once and stored, while the scripts
they run are looked up each time. Creating, updating, or deleting a `detect` script,
including through an import, therefore marks every system so its next check detects
its package managers again. Changing a manager's configuration entries also marks all
systems. Changing a system's manager settings or its own `detect` override marks that
system. Detection overrides remain eligible for switching to the default even when
their manager is missing. Marked systems carry `pkgManagersDetectionStale: 1`. A detection that
cannot finish for one package manager, because the connection dropped or it timed
out, keeps that manager's earlier result, and the system stays marked so its next
check tries again. Each host has its own detection revision. Saving a preview clears
the mark only when the scan completed with the current scripts and the settings
being saved, and the same host has received no newer result.

## Custom Links

Administrators only: read-only users and API tokens get `403`. See [Custom links](README.md#custom-links).

The `custom_links_enabled` setting (`"true"` by default) turns the feature off when set to `"false"`: systems then report no `customLinks`. The routes below still work, and the links and each system's choices are kept.

| Method | Endpoint                | Description                                                                                                  |
| ------ | ----------------------- | ------------------------------------------------------------------------------------------------------------ |
| GET    | `/api/custom-links`     | List links in their order, with the `systems` (`{ id, name }`) each is assigned to, `unusableOn` (those of them whose values do not make a valid URL, so their menus leave it out), and the `placeholders` a URL can use. |
| POST   | `/api/custom-links`     | Create a link from `{ name, url, description?, isDefault? }`, placed last. Returns `201` with `{ link }`.                |
| PUT    | `/api/custom-links/reorder` | Reorder links with `{ linkIds: number[] }`, which must name every link once. Systems without their own order list their links in this order. |
| PUT    | `/api/custom-links/:id` | Update the fields given. `isDefault: true` offers the link on every system that does not turn it off.        |
| DELETE | `/api/custom-links/:id` | Delete a link; it disappears from every system.                                                              |

A link's `url` is a template: `{{id}}`, `{{name}}`, `{{hostname}}`, `{{port}}`, and
`{{username}}` take each system's values, URL-encoded. The URL must start with a
scheme such as `https://`, which no placeholder can supply. `name` is at most 60
characters, `url` at most 2000, and `description` at most 200. A link that cannot be saved returns `400` with
`error`, a `code` (`nameRequired`, `nameTooLong`, `urlRequired`, `urlTooLong`,
`schemeRequired`, `schemeNotAllowed`, `unknownPlaceholder`, `invalidUrl`, or
`descriptionTooLong`), and the `values` the message uses, such as `{ "scheme": "javascript" }`.

## Credentials

| Method | Endpoint                   | Description                            |
| ------ | -------------------------- | -------------------------------------- |
| GET    | `/api/credentials`         | List saved SSH and secret credentials. |
| PUT    | `/api/credentials/reorder` | Reorder credentials.                   |
| GET    | `/api/credentials/:id`     | Get a credential with masked secrets.  |
| POST   | `/api/credentials`         | Create a credential.                   |
| PUT    | `/api/credentials/:id`     | Update a credential.                   |
| DELETE | `/api/credentials/:id`     | Delete a credential.                   |

Credential kinds are `usernamePassword`, `sshKey`, `certificate`, and `secret`.
`POST` and `PUT` accept `apiAccess` (boolean, default `false`), which allows API
tokens to use the credential; `PUT` keeps the current value if it is left out. API
tokens with `systems:add` or `systems:edit` can call the two `GET` routes, which then
leave out credentials without `apiAccess`. Tokens cannot change credentials.
A `secret` credential has a single `value` field. It must be one line of at
most 4096 characters, and responses mask it as `(stored)`. A credential that a
system references, either for SSH or for a secret config entry, cannot be
deleted. Its references list the system, plus `pkgManager` and `key` for secret
entries.

`language` and `time_format` in `settings` are the instance defaults. Each user
can override them for their own account; see [My Account](#my-account).

## My Account

Available to every signed-in user, including read-only users, but not to API tokens.

| Method | Endpoint                   | Description                                                                 |
| ------ | -------------------------- | --------------------------------------------------------------------------- |
| GET    | `/api/account/preferences` | The user's own `language`, `time_format`, and `theme` overrides. |
| PUT    | `/api/account/preferences` | Save `{ "language": "de", "time_format": "24h", "theme": "dark" }`. `null` removes a value.  |
| GET    | `/api/account/telegram`    | The user's Telegram connections and whether more can be added. |
| POST   | `/api/account/telegram/connect` | Create a one-time link to connect a Telegram account, after verifying `password` and, if enabled, `totpCode`. SSO sessions need a sign-in from the last 15 minutes instead. |
| GET    | `/api/account/telegram/connect/:id` | `status` is `waiting`, `found` (with the `account` that pressed Start), or `expired`. |
| POST   | `/api/account/telegram/connect/:id/confirm` | Connect the account that was found, given as `telegramUserId`. |
| DELETE | `/api/account/telegram/connect/:id` | Discard the link. |
| PATCH  | `/api/account/telegram/:linkId` | Change `allowUpgrades` (administrators only) or `systemIds` (`null` for all). |
| DELETE | `/api/account/telegram/:linkId` | Disconnect the Telegram account. |

`language` is `browser` or a language code, and `time_format` is `browser`,
`12h`, or `24h`. The `theme` preference accepts `system`, `light`, or `dark`.

## Users

Administrators only; read-only users and API tokens get `403`.

| Method | Endpoint                    | Description                                                                                        |
| ------ | --------------------------- | -------------------------------------------------------------------------------------------------- |
| GET    | `/api/users`                | List users with role, `source` (`local` or `oidc`), status, TOTP and passkey count, `oidcLink` (the linked SSO identity and its role, or `null`), and `telegramAccounts`. |
| POST   | `/api/users`                | Create a local user with `username`, `password`, `role`, and `requirePasswordChange` (default `true`). |
| PATCH  | `/api/users/:id`            | Change `role` (`admin` or `read-only`) or `disabled`. Disabling ends the user's sessions.          |
| POST   | `/api/users/:id/password`   | Set a new `password`, optionally with `requirePasswordChange` (default `true`). Ends the user's sessions and disconnects their Telegram accounts. |
| POST   | `/api/users/:id/reset-mfa`  | Remove the user's TOTP and passkeys, end their sessions, and disconnect their Telegram accounts. |
| POST   | `/api/users/:id/unlink-oidc` | Remove the user's linked SSO identity and end their sessions. Tokens limited by the SSO role now follow the local role, without gaining access. |
| POST   | `/api/users/:id/disconnect-telegram` | Disconnect the user's Telegram accounts. |
| DELETE | `/api/users/:id`            | Delete the user with their passkeys, API tokens, and preferences.                                  |

Rules:

- Administrators cannot change, disable, or delete their own account here.
- At least one enabled administrator must remain.
- OIDC users get their role from the identity provider on every sign-in and can only be deleted. They are created again at their next SSO sign-in.
- While password login is disabled and OIDC is not configured, a change that would leave no enabled administrator with a passkey is rejected with `400`. The same applies to `DELETE /api/passkeys/:id`.

While a user signs in with a password that an administrator chose and must
change, every API except `GET /api/settings` and the `/api/auth` routes returns
`403` with `{ "code": "PASSWORD_CHANGE_REQUIRED" }`, and passkey and TOTP
enrollment are refused. `user.passwordChangeRequired` in `GET /api/auth/status`
is `true` until `POST /api/auth/change-password` succeeds. Disabled users cannot
sign in (`403`, `"This account is disabled"`).

## Passkeys

| Method | Endpoint            | Description                               |
| ------ | ------------------- | ----------------------------------------- |
| GET    | `/api/passkeys`     | List passkeys for the authenticated user. |
| PATCH  | `/api/passkeys/:id` | Rename a passkey.                         |
| DELETE | `/api/passkeys/:id` | Remove a passkey. Refused for the last administrator passkey while it is the only sign-in method. |

## API Token Management

These routes manage API tokens and cannot be called with API tokens.

| Method | Endpoint          | Description                                                  |
| ------ | ----------------- | ------------------------------------------------------------ |
| GET    | `/api/tokens`     | List tokens for the authenticated user, each with its effective `permissions`. |
| POST   | `/api/tokens`     | Create a token with `name`, `expiresInDays`, and a `permissions` list. Without permissions the token can only read. `readOnly` is no longer accepted and returns `400`. |
| PATCH  | `/api/tokens/:id` | Rename a token.                                              |
| DELETE | `/api/tokens/:id` | Revoke a token.                                              |

On an account with a linked SSO identity, tokens with `roleSource: "oidc"` are limited by the SSO role instead of the local role. SSO sessions only see and manage those tokens, and tokens they create get that source.

## WebSocket

| Endpoint                     | Description                                                                                 |
| ---------------------------- | ------------------------------------------------------------------------------------------- |
| `/api/ws/systems/:id/output` | Live command output stream for one system. Auth is checked during the HTTP upgrade request. |
