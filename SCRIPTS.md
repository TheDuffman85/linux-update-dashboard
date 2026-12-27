# Scripts and sudoers

Use **Scripts** to inspect the SSH commands the [dashboard](README.md) runs, customize how it manages packages, and add your own maintenance tasks.

[Sudoers setup](#sudoers-setup) · [Service restart detection](#service-restart-detection) · [Upgrade scripts](#pre--and-post-upgrade-scripts) · [Group scripts](#group-scripts) · [Custom actions](#custom-actions) · [Output rules](#output-rules) · [Secrets](#secret-config-entries)

Use the list and grid buttons beside the search field to switch between rows and cards. Your browser remembers the Scripts view separately from the dashboard. Cards show all steps and commands. In list view, expand a row to see its steps. You can copy individual commands in either view. Search includes step labels and commands even when the rows are collapsed.

Importable custom package-manager bundles live in [`examples/`](examples/), including a [Docker Compose example](examples/docker-compose-package-manager.json). The Docker Compose example treats services as packages: checks pull images into the local Docker cache and compare them with running containers, while upgrade operations recreate all or selected services. Configure its project path after importing it; the SSH user must be allowed to run Docker. Import the bundle under additional package-manager keys to manage multiple Compose projects on the same system.

- Built-in scripts for APT, DNF, YUM, Pacman, APK, Flatpak, Snap, deb-get, system-info, service restart detection, needrestart detection, reboot, and restart services are read-only and can be copied. Update checks and installed-package lists for built-in package managers keep the built-in parser, even after you edit the commands of a copy, so the edited commands must print the same format.
- Custom scripts can define shell steps, operation type, parser settings, installed-package inventory parsing, and system-info section mapping.
- Each check's activity entry lists what it ran to prepare before the update checks: service restart detection and needrestart detection where they are turned on, system info, and package-manager detection when it runs. The check after an upgrade, autoremove, or repair writes no entry of its own; these steps are added to that operation's entry instead, or, when an upgrade ran for several package managers, to its last entry. System info and the restart scans show a summary of what they found, or the raw output when nothing could be read from it.
- Per-system overrides can replace individual operations such as `apt/check_updates`, `apt/package_info`, `apt/repair_issue`, `apt/autoremove`, `apt/upgrade_all`, `system/reboot`, `system/service_restart_scan`, `system/needrestart_scan`, or `system/restart_services`. A system without an override uses **Standard**: the script set as default, else the built-in script, else the oldest custom script for that operation. The **Scripts** tab in the system's settings names the script Standard uses. Setting a new default does not change systems with an override; the Scripts page lists them and can switch them to Standard.
- Custom package managers can define display labels, parser regexes, optional config entries, and import/export bundles. A system stores a config entry only when it is set to something other than the entry's default, so changing a default reaches every system that has not set its own value. **Reset to default** in the system's **Package managers** tab removes a value of its own.
- Every package manager, built-in or custom, has a switch under **Package managers**. Turned off, it is [ignored on all systems](README.md#supported-package-managers).

## Custom package managers

The dashboard protects scripts and package managers that are in use from deletion. For tokens and passwords, configure [secret entries](#secret-config-entries).

Command placeholders include `{{package}}`, `{{packages}}`, `{{quotedPackage}}`, `{{quotedPackages}}`, `{{service}}`, `{{manager}}`, `{{config.someKey}}`, and `{{sudo:COMMAND}}`. Custom parser regexes should use named capture groups such as `packageName`, `newVersion`, `currentVersion`, `architecture`, and `repository`. Installed-package regexes can also capture a one-line `summary`.

Custom managers named `docker`, `podman`, or `pkg` from before these became built-in are renamed to `docker-custom`, `podman-custom`, or `pkg-custom`, with a numeric suffix if needed.

**Upgrade all** runs the manager's **Upgrade all** script. Without one, it runs **Upgrade selected** with the names of all visible updates, so hidden updates are left out. This applies wherever everything is upgraded: on the system page, in **Upgrade** on the dashboard, and in scheduled, MQTT, Telegram, and API upgrades. To keep a manager out of unattended upgrades, disable it on the system or give it neither script. Hiding updates only leaves them out of upgrades by name: an **Upgrade all** script still installs whatever it finds, for example when another manager on the system has updates. A manager with updates but no script to install them is reported as a warning, or as a failure when nothing else was upgraded.

Upgrading by name only accepts names of letters, digits, and `. _ + : ~ -`, or npm names such as `@scope/package`. If one of the updates to install has another name, that manager's upgrade fails, and the other managers and systems are still upgraded. An **Upgrade all** script has no such limit.

In an **Upgrade selected** script, use `{{packages}}` or `{{quotedPackages}}` to upgrade all packages in one run. A script that only uses `{{package}}` or `{{quotedPackage}}` runs once for each package. Each run is a command of its own with its own output rules, and if one fails, the others still run.

### Watchtower placeholders

Copies of the built-in Docker and Podman scripts use `{{config.watchtowerCheck}}`, `{{config.watchtowerAll}}`, and `{{config.watchtowerSelected}}` to run [Watchtower](README.md#container-updates). A placeholder on a line of its own ends the step if Watchtower fails. To handle the failure in the script, write for example `{{config.watchtowerCheck}} || status=$?`. Custom scripts without these placeholders run independently of the **Use Watchtower** setting.

These placeholders already include the [additional Watchtower options](README.md#container-updates). A script that starts Watchtower itself can insert them with `{{config.watchtowerArgs}}`, which quotes each option for the shell. It inserts all of them, so a script that uses `--monitor-only` fails if they include `--rolling-restart`.

### Mailcow

The [Mailcow example](examples/mailcow-package-manager.json) updates [Mailcow](https://mailcow.email) with its own `update.sh`:

- **Setup:** set `installPath` if Mailcow is not in `/opt/mailcow-dockerized`. Checks and updates need root or the rules from [Sudoers setup](#sudoers-setup). To verify the containers after an update, the SSH user must also be allowed to run Docker; otherwise the update ends with a warning.
- **Downtime:** an update stops all Mailcow containers until it has finished. It only runs when an update is pending. Back up Mailcow first, for example with a [pre-upgrade script](#pre--and-post-upgrade-scripts).
- **Major updates:** they are marked as kept back and not installed until you have read their release notes and set `approvedMajorUpdate` to the version, such as `2026-11`. `update.sh` asks about them when you run it by hand, but not in the forced mode that unattended updates need.
- **Forced mode:** `update.sh --force` also deletes old Mailcow images and an unused Solr volume, resets a changed Git remote to the official repository, and can enable IPv6 in Docker's `daemon.json` and restart Docker.
- **Hooks:** checks do not run Mailcow's `pre_update_hook.sh`; updates do.

## Package details

The [package details view](README.md#package-details) runs the manager's lookup script on demand. Use `{{package}}` or `{{quotedPackage}}` for the selected package. Copies of built-in scripts must preserve the output format. Custom managers can use [secret config entries](#secret-config-entries) and return plain text.

| Manager | Inventory description | Details lookup |
| --- | --- | --- |
| APT | `${binary:Summary}` from `dpkg-query` | `apt-cache show --no-all-versions`, falling back to `dpkg-query -s` |
| deb-get | `${binary:Summary}` from `dpkg-query` | `dpkg-query -s` |
| DNF / YUM | `%{SUMMARY}` from `rpm -qa` | `rpm -qi` for installed packages, otherwise `dnf -C info` / `yum -C info` |
| Pacman | `Description` from `pacman -Qi` | `pacman -Qi`, falling back to `pacman -Si` |
| pkg | `%c` from `pkg query` | `pkg info` |
| APK | — | `apk info -d -w -s` |
| Flatpak | `description` column of `flatpak list` | `flatpak info` |
| Snap | — | `snap info` |
| Custom | optional `summary` regex group | the manager's **Package details** script, if it has one |

## Sudoers setup

For restricted automation accounts, use a dedicated SSH user and leave the dashboard sudo password unset. Choose **Sudoers setup** from the system's actions menu on the system page or in dashboard **Edit mode** to generate a least-privilege allowlist in `/etc/sudoers.d` on Linux or `/usr/local/etc/sudoers.d` on FreeBSD and pfSense. If the preview says **template only**, replace every `REPLACE_WITH_ABSOLUTE_PATH` placeholder with the correct directory on the target host before installing the file. Review generated files before installing them, keep commands exact, prefer absolute executable paths, leave selected-package wildcard rules commented unless needed, and avoid broad rules such as `NOPASSWD: ALL` or `sudo sh <writable-script>`.

**Read-only lookups** are the one exception to exact, active rules. Some lookups must run as root and take a different argument list every time, such as `deb-get show <app>`. The generated file lists these in their own active section as `<command> *`. Only commands on a fixed allowlist in the dashboard qualify, and only in check or inventory steps. A custom script that passes a variable to any other sudo command still gets a warning instead of a rule.

[Package details](README.md#package-details) lookups never use sudo, so they add nothing to the generated file. This also holds for custom Package details scripts: a script that calls sudo, doas, pkexec, or run0, even quoted or by path, is rejected when it is saved, and the lookup never receives the sudo password. The check guards against mistakes; it cannot stop a command name that is built at run time, so review custom scripts like any other script. They are listed in the system's command reference for review.

For an SSH user named `updater`, validate the generated file after installation.

```bash
sudo chmod 440 /etc/sudoers.d/linux-update-dashboard-updater
sudo visudo -cf /etc/sudoers.d/linux-update-dashboard-updater
```

Package maintenance remains privileged because package scripts run as root. The goal is to limit the dashboard account to the required maintenance commands.

## Service restart detection

On systems with [service restart detection](README.md#service-restarts) turned on, each refresh runs the **Service restart detection** script, then the **needrestart detection** script if **Also ask needrestart** is on, and then system info. Both appear as steps in the activity entry of the check, with a summary of what they found. Their steps run in order as separate commands, and their output is read together, so a custom script can print its section across several steps. Exit codes are ignored; only the printed section counts.

Service restart detection prints this section, with tabs between the fields of a process line:

```text
===RESTART_SERVICES===
INIT=systemd
STATUS=ok
SERVICE<TAB>nginx.service<TAB>812<TAB>nginx<TAB>/usr/lib/x86_64-linux-gnu/libssl.so.3
MANAGER<TAB>-<TAB>1<TAB>systemd
SESSION<TAB>-<TAB>2051<TAB>bash
PROCESS<TAB>-<TAB>3307<TAB>qemu-system-x86
```

- `INIT` is `systemd`, `openrc`, `procd` (OpenWrt), or `other`; the built-in restart script supports all but the last.
- `STATUS` is `ok`, `partial` (only the SSH user's processes), `denied` (sudo refused), or `unsupported`; anything but `ok` shows a warning on the system page.
- `SERVICE` lines name the unit, PID, command name, and any replaced files. `MANAGER` marks PID 1, `SESSION` a process in a user session, and `PROCESS` one outside a service. `PROCESS` lines count toward the service restart flag once per command name, unless the name is on the skip list.

Without the section, the previous list is kept and marked out of date, which blocks restarts until a scan succeeds.

If a result matches a credential, the dashboard hides that result and warns that the scan is incomplete. Other services remain available. When a kernel or microcode version is hidden, the reboot warning still appears.

needrestart detection prints `===NEEDRESTART===`, then `STATUS=` (`ok`, `partial`, `not_started`, `missing`, or `failed`), needrestart's `NEEDRESTART-KSTA`, `KCUR`, `KEXP`, `UCSTA`, `UCCUR`, and `UCEXP` lines, and one service name per line. Its services are added to the list and marked as reported only by needrestart. Without the section, needrestart counts as failed and the list keeps what service restart detection found.

Sudoers setup takes the scan rules from the scripts a system uses, so a custom script's sudo calls get their own rules.

## Pre- and post-upgrade scripts

Use these to prepare a system for patching and restore it afterwards, for example to stop a cluster manager and start it again. Create a custom script with the **Pre-upgrade** or **Post-upgrade** operation on the **Scripts** page. A script only runs where you turn it on:

- **On every system:** star it on the **Scripts** page to make it the default. It then runs on all systems that have no choice of their own, including ones you add later.
- **On one system:** edit the system and pick the script in the **Scripts** tab. **Standard** follows the default, and **None** opts the system out, so it stays out even if the default changes.

Each script runs once per upgrade, however many package managers the system has. They wrap bulk upgrades, full upgrades, and selected-package upgrades from every source, including schedules, MQTT, Telegram, and the API. Autoremove, repairs, and reboots do not trigger them.

| Situation | Upgrade | Post-upgrade script |
|---|---|---|
| Pre-upgrade script fails, for example by exiting non-zero | Skipped | Does not run, so undo any partial work in the pre-upgrade script |
| Pre-upgrade script is cancelled or interrupted | Skipped | Does not run; the system page offers to run it |
| Upgrade succeeds, fails, or is cancelled | Ran | Runs |
| SSH drops or the host reboots during the upgrade | Reconnects, then upgrades the remaining package managers | Runs after the upgrade |
| The host does not come back within 5 minutes | Unknown | Does not run, because the upgrade may still be running; the system page offers to run it |
| The dashboard restarts during an **Upgrade Systems** run | Resumes | Runs when the upgrade finishes |
| The dashboard restarts during a script in an **Upgrade Systems** run | Not repeated | Attaches to the running step and runs the remaining steps |
| The dashboard restarts during any other upgrade | Continues on the host | Does not run; the system page offers to run it |
| You cancel while the dashboard is reconnecting and the host cannot be reached | Unknown | Does not run, because the upgrade may still be running; the system page offers to run it |

- **Failures:** a failed pre- or post-upgrade script fails the operation. In an **Upgrade Systems** run or an update schedule, it also cancels the later priorities in the same dashboard group. Cancelling a pre-upgrade script does the same once it has started on the host, or when a post-upgrade script is already pending, because the node may still be out of service. A post-upgrade script that did not finish leaves a warning on the system page, with buttons to run it or dismiss the warning. Before you run it, check that no upgrade is still running on the host.
- **Steps:** each step runs as its own command with its own shell state, and a failed step stops the script.
- **Sudo:** when the system has a dashboard sudo password, use one `{{sudo:COMMAND}}` per step, because the password is delivered once per step. Scripts that apply to the system, including defaults, are included in the **Sudoers setup** output.
- **Warnings:** a step that an [output rule](#output-rules) marks as a warning does not stop the script. The upgrade still runs, and its result becomes a warning.
- **Environment:** `LUDASH_OPERATION` holds `upgrade_all`, `full_upgrade_all`, `upgrade_package`, or `manual`. Post-upgrade scripts also get `LUDASH_UPGRADE_RESULT` with `success`, `warning`, `failed`, `cancelled`, or `unknown`. `warning` means the upgrade finished but needs attention, for example because an output rule matched, a pre-upgrade script reported a warning, or SSH dropped and the dashboard reconnected. Scripts that check for `success` should also accept `warning`. `sudo` usually does not pass these variables on, so read them in the script itself.
- **Write them to be safe to repeat:** running a pending script from the system page repeats it, and a step that was just starting when the dashboard restarted can run again.

## Group scripts

A dashboard group can also run one pre-upgrade and one post-upgrade script for the whole group, on a system you choose. Use this when a service elsewhere must be stopped while the group is patched, for example a cluster manager in front of several database nodes. The system can be in the group or outside it, and does not need updates of its own.

In dashboard **Edit mode**, open **Group scripts** in the group's header, then pick a **Pre-upgrade** and/or **Post-upgrade** custom script and the system each runs on. Either can be left empty.

Instead of a system, **Runs on** can also be **Each system of this group in the batch**. The script then runs at the same time on every system of the group that the batch upgrades, for example to put each node of a cluster into standby before any of them is patched, and to bring them all back afterwards. Group members without updates, and read-only ones, are left alone. Each phase chooses on its own, so a pre-upgrade script on each node can be paired with a post-upgrade script on a manager, or the other way around.

Group scripts run when a batch upgrades systems of the group: the **Upgrade** button of the dashboard or the group, and update schedules. Upgrading a single system from its page, MQTT, Telegram, or the per-system API does not run them.

- **Order:** group pre-upgrade script, then the group's upgrades by system priority (each with its own pre- and post-upgrade scripts), then the group post-upgrade script. Each group script runs once per batch, or once on each of the group's systems in the batch.
- **One batch at a time:** when two batches upgrade systems of the same group and either runs group scripts, the later batch waits until the earlier one has finished with the group, so one batch's post-upgrade script cannot bring the group back while the other is still upgrading it. A batch also waits while the group's post-upgrade script runs from the dashboard warning, including after a dashboard restart.
- **Nothing left to upgrade:** if the updates are gone when the batch reaches the group, for example because their package manager was turned off, the group's scripts are skipped. A script that runs on each system is skipped only on the systems without updates. Once the pre-upgrade script has started, the post-upgrade script still runs.
- **Pre-upgrade fails:** the group's upgrades and its post-upgrade script are skipped. If it was cancelled or interrupted after it started on the host, the dashboard shows a warning on the group with buttons to run the post-upgrade script or dismiss the warning.
- **Pre-upgrade fails on one of several systems:** when it runs on each system, a failure on any of them still skips all of the group's upgrades. The post-upgrade script still runs to bring back the systems where the pre-upgrade script succeeded: on each of those systems when it also runs on each system, or once when it runs on one system. When both run on each system, a system whose pre-upgrade script failed is skipped. If a pre-upgrade run was interrupted, the dashboard may have lost track of it, so no post-upgrade script runs until you check it, as described below.
- **Post-upgrade:** runs even when upgrades failed or were held back. If it fails, the batch fails and the group shows the same warning. It does not run when the dashboard lost track of an upgrade in the group, for example because the host did not come back after SSH dropped, since that upgrade may still be running. The batch fails and the group shows the warning instead; run the script from there once the upgrade has finished. Until you do, or dismiss the warning, later batches do not run the group's post-upgrade script either, even when they upgrade the same host again, because the lost upgrade may use another package manager. The warning names the hosts, and **Run** asks you to confirm that their upgrades have ended.
- **Running it from the warning:** `LUDASH_GROUP_SYSTEMS` holds the systems of the batches that left the script pending, not every system now in the group. A later batch whose post-upgrade script succeeds clears the warning only for its own systems. While the warning is shown, or a batch of the group is queued or running, the post-upgrade script cannot be switched to another script or system, or between one system and each system; removing it is allowed and clears the warning.
- **On each system:** a post-upgrade script that runs on each system is owed only to the systems where it failed or did not run. Running it from the warning repeats it on just those systems, all at once, and clears each system where it succeeds. If the warning holds no systems, it runs on the group's systems that are not read-only. A system it is owed to cannot be deleted, and the run is refused while one of them is read-only.
- **Update schedules:** a group script that does not pass makes the schedule's result a warning, even when every upgrade succeeded.
- **Restarts:** a dashboard restart resumes the batch; a running group script attaches to its running step, and a pending post-upgrade script still runs. If the system it runs on was made read-only in the meantime, the step already running is followed to its end but no further step starts.
- **Environment:** `LUDASH_OPERATION` (`upgrade_all`, `full_upgrade_all`, or `manual` when run from the warning), `LUDASH_GROUP_NAME`, and `LUDASH_GROUP_SYSTEMS` with the names of the group's systems in the batch, one per line. The post-upgrade script also gets `LUDASH_UPGRADE_RESULT` with the group's worst result: `failed`, `cancelled`, `warning`, `success`, or `unknown`.
- **Activity:** the runs appear in the activity history of the system they run on. A batch is refused while that system is read-only, and a script that a group uses cannot be deleted. A group cannot be deleted while a batch still has work for it, and the system a group script runs on cannot be deleted while that script is queued, running, or still owed.
- **Sudo:** the **Sudoers setup** output of the system a group script runs on includes that script's commands. A script that runs on each system is included in the output of every system in the group. A system that leaves the group while the post-upgrade script is still owed to it keeps that script's commands until it has run or the warning is dismissed.

## Custom actions

Custom actions add your own commands to the menu next to **Reboot** on the system page, for example to recreate a Docker Compose stack with `docker compose up -d --force-recreate`. Create a custom script with the **Custom action** operation on the **Scripts** page. Its name becomes the menu entry, and its description is shown when you confirm the run. A system can offer any number of actions:

- **On every system:** star the action on the **Scripts** page. It is then offered on all systems, including ones you add later, and several actions can be starred at once.
- **On one system:** edit the system, open the **Scripts** tab, and tick the action under **Custom actions**. Unticking an action that is on every system turns it off for that system only.

Running an action asks for confirmation, then streams the output to the system page and stores it in the activity history. It can be cancelled like other operations. It cannot start while another operation runs on the system. A [custom action schedule](README.md#scheduling-and-upgrade-all-priorities) can run it on a cron schedule; a scheduled run waits for the other operation to finish instead.

- **Steps:** each step runs as its own command with its own shell state, and a failed step stops the action. Use one `{{sudo:COMMAND}}` per step when the system has a dashboard sudo password. Actions a system offers are included in its **Sudoers setup** output.
- **Results:** a non-zero exit code fails the action. [Output rules](#output-rules) can turn a result into a warning or a failure instead.
- **Environment:** `LUDASH_TRIGGER` holds `manual` or `schedule`.
- **Restarts:** the running step keeps going on the host if SSH drops or the dashboard restarts. After a dashboard restart, the activity entry becomes a warning and the remaining steps do not run.
- **Permissions:** read-only users cannot run actions. API tokens need the `updates:apply` permission, and they cannot change which systems offer an action.
- **Deleting:** an action that systems offer or a schedule runs cannot be deleted. Unstar it, untick it on its systems, and remove the schedule first.

## Output rules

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
| Check updates, installed packages, issue repair, pre- and post-upgrade scripts, custom actions | Each step on its own. Rules can be limited to a step by its label. |
| Upgrade all, full upgrade, selected-package upgrades, autoremove | The steps run as one command that stops at the first failed step, so rules see the combined output and the final exit code. |
| Detection, package details, system info, service restart and needrestart detection, reboot, service restarts | No rules. |

What each result does:

- **Success** treats the result as successful, even with a non-zero exit code. In update checks it also hides the parser's warning for that step.
- **Warning** keeps going but flags the result: the step and the operation show a warning, schedules and **Upgrade Systems** runs count it as a warning, and post-upgrade scripts get `LUDASH_UPGRADE_RESULT=warning`.
- **Failed** fails the result even with exit code 0. Where steps run separately, a failed step stops the script, as a non-zero exit code would.
- Rules only change how a result is reported. Parsers still read update lists, pins, and installed packages from the output as usual. Results the dashboard has to guess after a reboot, without a real exit code, are never matched.

Example for the `apk` case above. On a copy of **Upgrade all** for APK:

| Output matches | Output does not match | Result | Message |
|---|---|---|---|
| `^(?<count>\d+) errors?;` | `^ERROR:` | Warning | `apk counted $<count> pre-existing error(s)` |

A copy of the APK update check can do the same for its **Detecting kept-back packages** step with the result **Success**. Real problems, such as `ERROR: unable to select packages`, still fail.

Rules are part of the script, so they are included when you export and import custom package-manager bundles.

## Secret config entries

Mark a config entry as secret when a script needs a token or password, for example a GitHub token that raises API rate limits. A secret entry has no default value. Instead, it names the environment variable the script reads, such as `DEBGET_TOKEN`. Each system then assigns a **Secret** credential from the **Credentials** page.

- The value is stored encrypted, like every other credential. It is never returned by the API, included in bundle exports, or copied anywhere except the systems that reference it.
- At run time the dashboard sends the value over the SSH channel's stdin, ahead of the sudo password. A short preamble reads it into the environment variable. The command text, the process list on the host, the detached script in `/tmp`, the activity history, and the command shown in the browser contain only the variable name.
- Command output is redacted of the value before it is streamed, stored, or logged. Values shorter than 6 characters are not redacted.
- Scripts reference the variable, for example `"$DEBGET_TOKEN"`. `{{config.<key>}}` placeholders are rejected for secret entries.
- Enable **Keep through sudo** on the entry when a root command needs the variable. sudo's default `env_reset` drops it otherwise, so the generated sudoers file adds `Defaults:<user> env_keep += "DEBGET_TOKEN"`. Command rules stay exact, and the value never appears in sudo's command line or auth log. Accounts with full sudo access need this line too. Names that change shell, loader, interpreter, or sudo behavior, such as `PATH`, `LD_*`, `BASH_ENV`, `PYTHONPATH`, or `SUDO_*`, are rejected.

The tool that receives the secret decides what happens next. A tool that passes it to `curl` on the command line makes it visible in the host's process list while that command runs.
