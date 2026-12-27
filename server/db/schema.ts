import {
  type AnySQLiteColumn,
  sqliteTable,
  text,
  integer,
  primaryKey,
  real,
  unique,
} from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

export const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  username: text("username").notNull().unique(),
  passwordHash: text("password_hash"),
  totpSecret: text("totp_secret"),
  totpEnabled: integer("totp_enabled").notNull().default(0),
  lastTotpStep: integer("last_totp_step"),
  sessionVersion: integer("session_version").notNull().default(0),
  authProvider: text("auth_provider").notNull().default("password"),
  oidcIssuer: text("oidc_issuer"),
  oidcSubject: text("oidc_subject"),
  isAdmin: integer("is_admin").notNull().default(0),
  role: text("role").notNull().default("admin"),
  disabled: integer("disabled").notNull().default(0),
  // Set when an administrator chose the password; cleared once the user replaces it.
  passwordChangeRequired: integer("password_change_required").notNull().default(0),
  // Set when a local account has a linked SSO identity: "verified" by its owner, or
  // matched by "username". SSO sessions of such an account use the SSO role and
  // session version below, so the identity provider cannot affect local sign-ins.
  oidcLinkedAt: text("oidc_linked_at"),
  oidcLinkMethod: text("oidc_link_method"),
  oidcUsername: text("oidc_username"),
  oidcRole: text("oidc_role"),
  oidcSessionVersion: integer("oidc_session_version").notNull().default(0),
  // Keeps automatic linking by username away from this account.
  oidcAutoLinkBlocked: integer("oidc_auto_link_blocked").notNull().default(0),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(datetime('now'))`),
});

// Display preferences each user saves for themselves (language, time format).
export const userPreferences = sqliteTable(
  "user_preferences",
  {
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    value: text("value").notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.key] })],
);

// Dashboard sessions ended by logout, kept until every token of them has expired.
export const revokedSessions = sqliteTable("revoked_sessions", {
  sessionId: text("session_id").primaryKey(),
  expiresAt: integer("expires_at").notNull(),
});

// OpenID Connect back-channel logout: provider session IDs that were logged out,
// kept until the dashboard sessions bound to them have expired.
export const oidcRevokedSessions = sqliteTable(
  "oidc_revoked_sessions",
  {
    issuer: text("issuer").notNull(),
    sessionId: text("session_id").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.issuer, table.sessionId] })],
);

// Logout tokens already applied, so a repeated notification cannot revoke later sign-ins.
export const oidcProcessedLogouts = sqliteTable(
  "oidc_processed_logouts",
  {
    issuer: text("issuer").notNull(),
    tokenId: text("token_id").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.issuer, table.tokenId] })],
);

// Bumped by a logout to end an identity's sessions that carry no provider session ID.
export const oidcLogoutVersions = sqliteTable(
  "oidc_logout_versions",
  {
    issuer: text("issuer").notNull(),
    subject: text("subject").notNull(),
    version: integer("version").notNull(),
  },
  (table) => [primaryKey({ columns: [table.issuer, table.subject] })],
);

export const webauthnCredentials = sqliteTable("webauthn_credentials", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  credentialId: text("credential_id").notNull().unique(),
  publicKey: text("public_key").notNull(),
  signCount: integer("sign_count").notNull().default(0),
  transports: text("transports"),
  name: text("name"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(datetime('now'))`),
});

export const credentials = sqliteTable("credentials", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sortOrder: integer("sort_order").notNull().default(0),
  name: text("name").notNull(),
  kind: text("kind").notNull(),
  payload: text("payload").notNull(),
  /** 1 when API tokens may see this credential and use it for the hosts they choose. */
  apiAccess: integer("api_access").notNull().default(0),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(datetime('now'))`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`(datetime('now'))`),
});

export const systems = sqliteTable("systems", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sortOrder: integer("sort_order").notNull().default(0),
  name: text("name").notNull(),
  hostname: text("hostname").notNull(),
  port: integer("port").notNull().default(22),
  credentialId: integer("credential_id").references(() => credentials.id, {
    onDelete: "restrict",
  }),
  proxyJumpSystemId: integer("proxy_jump_system_id").references(
    (): AnySQLiteColumn => systems.id,
    {
      onDelete: "restrict",
    },
  ),
  authType: text("auth_type").notNull().default("password"),
  username: text("username").notNull(),
  encryptedPassword: text("encrypted_password"),
  encryptedPrivateKey: text("encrypted_private_key"),
  encryptedKeyPassphrase: text("encrypted_key_passphrase"),
  encryptedSudoPassword: text("encrypted_sudo_password"),
  hostKeyVerificationEnabled: integer("host_key_verification_enabled")
    .notNull()
    .default(1),
  trustedHostKey: text("trusted_host_key"),
  trustedHostKeyAlgorithm: text("trusted_host_key_algorithm"),
  trustedHostKeyFingerprintSha256: text("trusted_host_key_fingerprint_sha256"),
  hostKeyTrustedAt: text("host_key_trusted_at"),
  pkgManager: text("pkg_manager"),
  detectedPkgManagers: text("detected_pkg_managers"),
  // Set when a detection script changed since the list above was found; the next check detects again.
  pkgManagersDetectionStale: integer("pkg_managers_detection_stale").notNull().default(0),
  pkgManagersDetectionVersion: text("pkg_managers_detection_version"),
  // Set when the SSH target changed since the list above was found, so it may describe another machine.
  pkgManagersFromOldTarget: integer("pkg_managers_from_old_target").notNull().default(0),
  disabledPkgManagers: text("disabled_pkg_managers"),
  /** JSON `{ "apt": 2 }`: how often each manager was turned off, for this system or for all. */
  pkgManagerTurnOffs: text("pkg_manager_turn_offs"),
  pkgManagerConfigs: text("pkg_manager_configs"),
  pkgManagerSecretRefs: text("pkg_manager_secret_refs"),
  autoHideKeptBackUpdates: integer("auto_hide_kept_back_updates")
    .notNull()
    .default(0),
  osId: text("os_id"),
  osIdLike: text("os_id_like"),
  osName: text("os_name"),
  osVersion: text("os_version"),
  osVersionCodename: text("os_version_codename"),
  kernel: text("kernel"),
  hostnameRemote: text("hostname_remote"),
  uptime: text("uptime"),
  uptimeSeconds: real("uptime_seconds"),
  arch: text("arch"),
  cpuCores: text("cpu_cores"),
  memory: text("memory"),
  disk: text("disk"),
  bootId: text("boot_id"),
  rebootDismissedBootId: text("reboot_dismissed_boot_id"),
  rebootDismissedUptimeSeconds: real("reboot_dismissed_uptime_seconds"),
  rebootDismissedAt: text("reboot_dismissed_at"),
  osLifecycleDismissedKey: text("os_lifecycle_dismissed_key"),
  osLifecycleDismissedAt: text("os_lifecycle_dismissed_at"),
  rootUserBannerDismissed: integer("root_user_banner_dismissed")
    .notNull()
    .default(0),
  rootUserBannerDismissedHostKeyFingerprintSha256: text(
    "root_user_banner_dismissed_host_key_fingerprint_sha256",
  ),
  repositorySourceEditingEnabled: integer("repository_source_editing_enabled")
    .notNull()
    .default(0),
  excludeFromUpgradeAll: integer("exclude_from_upgrade_all")
    .notNull()
    .default(0),
  /**
   * 1 when the dashboard may only read from the system: checks and info still
   * run, but nothing that changes the host (upgrades, reboot, scripts, ...).
   */
  readOnly: integer("read_only").notNull().default(0),
  dashboardGroupId: integer("dashboard_group_id").references(
    (): AnySQLiteColumn => dashboardGroups.id,
    { onDelete: "set null" },
  ),
  dashboardOrder: integer("dashboard_order").notNull().default(0),
  updatePriority: integer("update_priority").notNull().default(1),
  hidden: integer("hidden").notNull().default(0),
  needsReboot: integer("needs_reboot").notNull().default(0),
  /** Latest service-restart scan as JSON (ServiceRestartInfo), or null when not collected. */
  serviceRestartInfo: text("service_restart_info"),
  /** Result of countServicesNeedingRestart for the latest scan; kept for lists and stats. */
  serviceRestartCount: integer("service_restart_count").notNull().default(0),
  /** JSON array of skip patterns; null uses the default skip list. */
  serviceRestartSkipPatterns: text("service_restart_skip_patterns"),
  /** 1 when each refresh scans for services that need a restart; opt-in per system. */
  serviceRestartEnabled: integer("service_restart_enabled").notNull().default(0),
  /** 1 when the scan also runs needrestart as root; opt-in per system. */
  serviceRestartNeedrestart: integer("service_restart_needrestart").notNull().default(0),
  /** 1 when the notice that offers the scan was dismissed for this system. */
  serviceRestartBannerDismissed: integer("service_restart_banner_dismissed").notNull().default(0),
  /**
   * The scan problem whose warning was dismissed.
   * Cleared once a scan reports anything else, so a new or returning problem warns again.
   */
  serviceRestartWarningDismissed: text("service_restart_warning_dismissed"),
  postUpgradePendingAt: text("post_upgrade_pending_at"),
  systemInfoUpdatedAt: text("system_info_updated_at"),
  isReachable: integer("is_reachable").notNull().default(0),
  lastSeenAt: text("last_seen_at"),
  /** JSON `{ [pkgManager]: PkgManagerCheck }`, see cache-service. Null when none was checked. */
  pkgManagerChecks: text("pkg_manager_checks"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(datetime('now'))`),
  lastNotifiedHash: text("last_notified_hash"),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`(datetime('now'))`),
});

export const dashboardGroups = sqliteTable("dashboard_groups", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  sortOrder: integer("sort_order").notNull().default(0),
  updatePriority: integer("update_priority").notNull().default(1),
  /** One of `DASHBOARD_GROUP_COLORS`, or null when the group has no color. */
  color: text("color"),
  /**
   * A pre-upgrade script that runs once on `preUpgradeSystemId` before a batch
   * upgrades any system of the group, for example to stop a cluster manager.
   */
  preUpgradeScriptId: text("pre_upgrade_script_id"),
  preUpgradeSystemId: integer("pre_upgrade_system_id").references(
    (): AnySQLiteColumn => systems.id,
    { onDelete: "set null" },
  ),
  /**
   * 1 when the pre-upgrade script runs on each of the group's systems that the batch
   * upgrades, in parallel, instead of once on `preUpgradeSystemId`, which is then null.
   */
  preUpgradeAllSystems: integer("pre_upgrade_all_systems").notNull().default(0),
  /** A post-upgrade script that runs once on `postUpgradeSystemId` after the group's upgrades. */
  postUpgradeScriptId: text("post_upgrade_script_id"),
  postUpgradeSystemId: integer("post_upgrade_system_id").references(
    (): AnySQLiteColumn => systems.id,
    { onDelete: "set null" },
  ),
  /** Like `preUpgradeAllSystems`, for the post-upgrade script. */
  postUpgradeAllSystems: integer("post_upgrade_all_systems").notNull().default(0),
  /** Set while the group's post-upgrade script still has to run after a batch. */
  postUpgradePendingAt: text("post_upgrade_pending_at"),
  /**
   * JSON array of `{ systemId, name }` for the systems whose batches still need the
   * post-upgrade script, so running it from the dashboard covers those systems and no
   * others. Matched by ID, since systems can share a name.
   */
  postUpgradePendingSystems: text("post_upgrade_pending_systems"),
  /**
   * JSON array of `{ systemId, name }` for the group's systems whose upgrade may still
   * be running because the dashboard lost track of it. No batch runs the group's
   * post-upgrade script until it is run from the dashboard or the warning is dismissed.
   */
  upgradeUnknownSystems: text("upgrade_unknown_systems"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(datetime('now'))`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`(datetime('now'))`),
});

export const updateCache = sqliteTable(
  "update_cache",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    systemId: integer("system_id")
      .notNull()
      .references(() => systems.id, { onDelete: "cascade" }),
    pkgManager: text("pkg_manager").notNull(),
    packageName: text("package_name").notNull(),
    currentVersion: text("current_version"),
    newVersion: text("new_version").notNull(),
    /** Shown instead of the versions when those are not readable, such as the IDs of container images. */
    currentVersionLabel: text("current_version_label"),
    newVersionLabel: text("new_version_label"),
    architecture: text("architecture"),
    repository: text("repository"),
    isSecurity: integer("is_security").notNull().default(0),
    isKeptBack: integer("is_kept_back").notNull().default(0),
    cachedAt: text("cached_at")
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [unique().on(table.systemId, table.pkgManager, table.packageName)],
);

export const installedPackageCache = sqliteTable(
  "installed_package_cache",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    systemId: integer("system_id")
      .notNull()
      .references(() => systems.id, { onDelete: "cascade" }),
    pkgManager: text("pkg_manager").notNull(),
    packageName: text("package_name").notNull(),
    currentVersion: text("current_version").notNull(),
    architecture: text("architecture"),
    repository: text("repository"),
    /** One-line package description from the inventory listing, when the manager provides one. */
    summary: text("summary"),
    cachedAt: text("cached_at")
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [
    unique().on(
      table.systemId,
      table.pkgManager,
      table.packageName,
      table.architecture,
    ),
  ],
);

export const hiddenUpdates = sqliteTable(
  "hidden_updates",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    systemId: integer("system_id")
      .notNull()
      .references(() => systems.id, { onDelete: "cascade" }),
    pkgManager: text("pkg_manager").notNull(),
    packageName: text("package_name").notNull(),
    currentVersion: text("current_version"),
    newVersion: text("new_version").notNull(),
    /** Shown instead of the versions when those are not readable, such as the IDs of container images. */
    currentVersionLabel: text("current_version_label"),
    newVersionLabel: text("new_version_label"),
    architecture: text("architecture"),
    repository: text("repository"),
    isSecurity: integer("is_security").notNull().default(0),
    isKeptBack: integer("is_kept_back").notNull().default(0),
    hideReason: text("hide_reason", { enum: ["manual", "kept_back"] })
      .notNull()
      .default("manual"),
    active: integer("active").notNull().default(1),
    lastMatchedAt: text("last_matched_at")
      .notNull()
      .default(sql`(datetime('now'))`),
    inactiveSince: text("inactive_since"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(datetime('now'))`),
    updatedAt: text("updated_at")
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [
    unique().on(
      table.systemId,
      table.pkgManager,
      table.packageName,
      table.newVersion,
    ),
  ],
);

export const knownPins = sqliteTable(
  "known_pins",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    systemId: integer("system_id")
      .notNull()
      .references(() => systems.id, { onDelete: "cascade" }),
    pkgManager: text("pkg_manager").notNull(),
    packageName: text("package_name").notNull(),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [unique().on(table.systemId, table.pkgManager, table.packageName)],
);

export const packageManagerIssues = sqliteTable(
  "package_manager_issues",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    systemId: integer("system_id")
      .notNull()
      .references(() => systems.id, { onDelete: "cascade" }),
    pkgManager: text("pkg_manager").notNull(),
    issueKey: text("issue_key").notNull(),
    title: text("title").notNull(),
    message: text("message").notNull(),
    repairCommand: text("repair_command"),
    active: integer("active").notNull().default(1),
    dismissedBootId: text("dismissed_boot_id"),
    dismissedUptimeSeconds: real("dismissed_uptime_seconds"),
    dismissedAt: text("dismissed_at"),
    detectedAt: text("detected_at")
      .notNull()
      .default(sql`(datetime('now'))`),
    lastSeenAt: text("last_seen_at")
      .notNull()
      .default(sql`(datetime('now'))`),
    resolvedAt: text("resolved_at"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(datetime('now'))`),
    updatedAt: text("updated_at")
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [unique().on(table.systemId, table.pkgManager, table.issueKey)],
);

export const updateHistory = sqliteTable("update_history", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  systemId: integer("system_id")
    .notNull()
    .references(() => systems.id, { onDelete: "cascade" }),
  action: text("action").notNull(),
  pkgManager: text("pkg_manager").notNull(),
  packageCount: integer("package_count"),
  packages: text("packages"),
  command: text("command"),
  steps: text("steps"),
  status: text("status").notNull(),
  output: text("output"),
  error: text("error"),
  startedAt: text("started_at")
    .notNull()
    .default(sql`(datetime('now'))`),
  completedAt: text("completed_at"),
});

export const upgradeBatches = sqliteTable("upgrade_batches", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  /** "upgrade_all" or "full_upgrade_all": which scripts the batch runs and what it reports to hooks. */
  operation: text("operation").notNull().default("upgrade_all"),
  status: text("status").notNull().default("queued"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(datetime('now'))`),
  startedAt: text("started_at"),
  completedAt: text("completed_at"),
});

export const upgradeBatchItems = sqliteTable("upgrade_batch_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  batchId: integer("batch_id")
    .notNull()
    .references(() => upgradeBatches.id, { onDelete: "cascade" }),
  /** For a group script, the system the script runs on. */
  systemId: integer("system_id")
    .notNull()
    .references(() => systems.id, { onDelete: "cascade" }),
  /**
   * "upgrade" upgrades the system. "group_pre" and "group_post" run the group's
   * pre- or post-upgrade script before or after the group's upgrades.
   */
  kind: text("kind").notNull().default("upgrade"),
  /** The group script that runs, for "group_pre" and "group_post", fixed when the batch is created. */
  scriptId: text("script_id"),
  /**
   * 1 for a group script that runs on each of the group's systems in the batch: this
   * run covers its own system, so the post-upgrade script owed after it is owed only
   * to that system.
   */
  allSystems: integer("all_systems").notNull().default(0),
  /**
   * JSON `{ operation, systemNames }` for a group post-upgrade script run from the
   * dashboard: the systems of the batches that left it pending. Batch scripts take
   * their systems from the batch instead.
   */
  scriptScope: text("script_scope"),
  /**
   * The system's name when the batch was created, for an "upgrade". The group's
   * scripts get these names, so a rename mid-batch cannot point the post-upgrade
   * script, or a retry of it, at another target than the pre-upgrade script.
   */
  systemName: text("system_name"),
  groupId: integer("group_id").references(() => dashboardGroups.id, {
    onDelete: "set null",
  }),
  groupSortOrder: integer("group_sort_order").notNull().default(0),
  systemSortOrder: integer("system_sort_order").notNull().default(0),
  defaultUpgradeModeOverride: text("default_upgrade_mode_override"),
  /** JSON `[{ pkgManager, packageName }]`: the updates an "upgrade" leaves out, or null for none. */
  excludedPackages: text("excluded_packages"),
  /** Replaced by `onlyPkgManagers`. Still read for batches that were queued before it existed. */
  onlyPkgManager: text("only_pkg_manager"),
  /** JSON `["apt"]`: the package managers an "upgrade" is limited to, or null for all of them. */
  onlyPkgManagers: text("only_pkg_managers"),
  /** JSON `["apt"]`: the package managers that had updates when an "upgrade" was queued. It upgrades no others. */
  queuedPkgManagers: text("queued_pkg_managers"),
  status: text("status").notNull().default("queued"),
  command: text("command"),
  pkgManager: text("pkg_manager").notNull().default("system"),
  historyId: integer("history_id").references(() => updateHistory.id, {
    onDelete: "set null",
  }),
  currentPkgManager: text("current_pkg_manager"),
  currentCommand: text("current_command"),
  remotePid: integer("remote_pid"),
  remoteLogFile: text("remote_log_file"),
  remoteExitFile: text("remote_exit_file"),
  remoteScriptFile: text("remote_script_file"),
  /** The addresses the command was started over, as in PersistentCommandInfo. */
  remoteRoute: text("remote_route"),
  preUpgradeUpdateCount: integer("pre_upgrade_update_count"),
  hookProgress: text("hook_progress"),
  /** JSON UpgradeProgress: how the upgrade went before the command that runs now. */
  upgradeProgress: text("upgrade_progress"),
  hookFailed: integer("hook_failed").notNull().default(0),
  /**
   * 1 when the dashboard lost track of the upgrade before it ended, so it may still
   * be running on the host and the group's post-upgrade script must wait.
   */
  upgradeStateUnknown: integer("upgrade_state_unknown").notNull().default(0),
  error: text("error"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(datetime('now'))`),
  startedAt: text("started_at"),
  completedAt: text("completed_at"),
});

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  description: text("description"),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`(datetime('now'))`),
});

export const schedules = sqliteTable("schedules", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sortOrder: integer("sort_order").notNull().default(0),
  name: text("name").notNull(),
  type: text("type").notNull(),
  enabled: integer("enabled").notNull().default(1),
  systemIds: text("system_ids"),
  config: text("config").notNull(),
  lastStartedAt: text("last_started_at"),
  lastRunAt: text("last_run_at"),
  lastRunStatus: text("last_run_status"),
  lastRunMessage: text("last_run_message"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(datetime('now'))`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`(datetime('now'))`),
});

export const customPackageManagers = sqliteTable("custom_package_managers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  label: text("label").notNull(),
  parserConfig: text("parser_config"),
  configEntries: text("config_entries"),
  /** Off means no system uses it: it is not detected, checked or upgraded anywhere. */
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(datetime('now'))`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`(datetime('now'))`),
});

export const customScripts = sqliteTable("custom_scripts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  description: text("description"),
  type: text("type").notNull(),
  operation: text("operation").notNull(),
  pkgManager: text("pkg_manager"),
  isDefault: integer("is_default", { mode: "boolean" })
    .notNull()
    .default(false),
  steps: text("steps").notNull(),
  parserConfig: text("parser_config"),
  systemInfoConfig: text("system_info_config"),
  outputRules: text("output_rules"),
  sourceScriptId: text("source_script_id"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(datetime('now'))`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`(datetime('now'))`),
});

export const systemScriptOverrides = sqliteTable(
  "system_script_overrides",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    systemId: integer("system_id")
      .notNull()
      .references(() => systems.id, { onDelete: "cascade" }),
    operationKey: text("operation_key").notNull(),
    scriptId: text("script_id").notNull(),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(datetime('now'))`),
    updatedAt: text("updated_at")
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [unique().on(table.systemId, table.operationKey)],
);

// Links offered in a system's custom links menu. `isDefault` offers one on
// every system; system_custom_links holds each system's own choices.
export const customLinks = sqliteTable("custom_links", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sortOrder: integer("sort_order").notNull().default(0),
  name: text("name").notNull(),
  url: text("url").notNull(),
  description: text("description"),
  isDefault: integer("is_default", { mode: "boolean" })
    .notNull()
    .default(false),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(datetime('now'))`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`(datetime('now'))`),
});

// A system's choice for one link, which wins over the link's default: `enabled`
// adds a link to the system, or with 0 leaves a link on all systems out of it.
export const systemCustomLinks = sqliteTable(
  "system_custom_links",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    systemId: integer("system_id")
      .notNull()
      .references(() => systems.id, { onDelete: "cascade" }),
    linkId: integer("link_id")
      .notNull()
      .references(() => customLinks.id, { onDelete: "cascade" }),
    enabled: integer("enabled", { mode: "boolean" }).notNull(),
  },
  (table) => [unique().on(table.systemId, table.linkId)],
);

// A system's own order for the links, which wins over the order of custom_links.
// A system without rows follows that order; a link it has no row for goes last.
export const systemCustomLinkOrder = sqliteTable(
  "system_custom_link_order",
  {
    systemId: integer("system_id")
      .notNull()
      .references(() => systems.id, { onDelete: "cascade" }),
    linkId: integer("link_id")
      .notNull()
      .references(() => customLinks.id, { onDelete: "cascade" }),
    sortOrder: integer("sort_order").notNull(),
  },
  (table) => [primaryKey({ columns: [table.systemId, table.linkId] })],
);

export const apiTokens = sqliteTable("api_tokens", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  name: text("name"),
  tokenHash: text("token_hash").notNull().unique(),
  // JSON list of write permissions; every token can read.
  permissions: text("permissions").notNull().default("[]"),
  // "oidc" tokens of a linked account are limited by its SSO role instead of its local role.
  roleSource: text("role_source").notNull().default("local"),
  expiresAt: text("expires_at"),
  lastUsedAt: text("last_used_at"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(datetime('now'))`),
});

// The Telegram bot of the instance, as a single row with ID 1. A row without a token
// means that an administrator removed the bot; no row, that none was ever set up.
export const telegramBot = sqliteTable("telegram_bot", {
  id: integer("id").primaryKey(),
  // Turned off, nothing is sent or received through Telegram, but everything stays set up.
  enabled: integer("enabled").notNull().default(1),
  encryptedToken: text("encrypted_token"),
  username: text("username"),
  commandsEnabled: integer("commands_enabled").notNull().default(0),
  upgradesEnabled: integer("upgrades_enabled").notNull().default(0),
  // Days a connection lasts after its user last used the dashboard; NULL for no limit.
  accessDays: integer("access_days"),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`(datetime('now'))`),
});

// Telegram accounts that may send commands to the bot as a dashboard user.
export const telegramLinks = sqliteTable("telegram_links", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  // Also the ID of the private chat with this account, whichever bot it writes to.
  telegramUserId: text("telegram_user_id").notNull().unique(),
  name: text("name"),
  username: text("username"),
  // "oidc" links of a linked account are limited by its SSO role instead of its local role.
  roleSource: text("role_source").notNull().default("local"),
  // JSON list of API token permissions; every link can read.
  permissions: text("permissions").notNull().default("[]"),
  // JSON list of the systems this connection is limited to; NULL for all.
  systemIds: text("system_ids"),
  // Set on links made from a notification channel of an earlier version.
  migrated: integer("migrated").notNull().default(0),
  linkedAt: text("linked_at")
    .notNull()
    .default(sql`(datetime('now'))`),
  lastActiveAt: text("last_active_at")
    .notNull()
    .default(sql`(datetime('now'))`),
});

// The MQTT broker that notifications and Home Assistant use. At most one row.
export const mqttBrokers = sqliteTable("mqtt_brokers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // Turned off, the broker is not used at all, but everything stays set up.
  enabled: integer("enabled").notNull().default(1),
  url: text("url").notNull(),
  username: text("username"),
  encryptedPassword: text("encrypted_password"),
  clientId: text("client_id"),
  keepaliveSeconds: integer("keepalive_seconds").notNull().default(60),
  connectTimeoutMs: integer("connect_timeout_ms").notNull().default(10_000),
  qos: integer("qos").notNull().default(1),
});

// What is published about the systems over MQTT, and whether Home Assistant shows it: as one device
// with an update entity per system. At most one row.
export const homeAssistantDevices = sqliteTable("home_assistant_devices", {
  // Part of the topics and entity IDs. A setup from before it moved out of the notification
  // channels keeps the ID of its channel, so that nothing changes in Home Assistant.
  id: integer("id").primaryKey({ autoIncrement: true }),
  brokerId: integer("broker_id")
    .notNull()
    .references(() => mqttBrokers.id),
  name: text("name").notNull(),
  // The name of the notification channel it was before; automations may use that attribute.
  channelName: text("channel_name"),
  // Whether anything is published, and commands are accepted.
  enabled: integer("enabled").notNull().default(1),
  // Whether it is announced to Home Assistant.
  discoveryEnabled: integer("discovery_enabled").notNull().default(1),
  discoveryPrefix: text("discovery_prefix").notNull(),
  baseTopic: text("base_topic").notNull(),
  publishApp: integer("publish_app").notNull().default(1),
  // JSON list of the systems it includes; NULL for all.
  systemIds: text("system_ids"),
  publishPackages: integer("publish_packages").notNull().default(1),
  publishConnectionDetails: integer("publish_connection_details").notNull().default(0),
  commandsEnabled: integer("commands_enabled").notNull().default(0),
  payloadInstall: text("payload_install").notNull(),
  // JSON list of the topics that hold a retained message of this device, to remove them once
  // they are not needed any more. NULL until something was published.
  publishedTopics: text("published_topics"),
});

// Retained messages to remove from a broker that Home Assistant does not use any more, until that
// broker could be reached. The connection is a copy, because the broker may be changed or deleted
// by then.
export const mqttCleanups = sqliteTable("mqtt_cleanups", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  deviceId: integer("device_id").notNull(),
  url: text("url").notNull(),
  username: text("username"),
  encryptedPassword: text("encrypted_password"),
  clientId: text("client_id"),
  keepaliveSeconds: integer("keepalive_seconds").notNull(),
  connectTimeoutMs: integer("connect_timeout_ms").notNull(),
  qos: integer("qos").notNull(),
  // JSON list.
  topics: text("topics").notNull(),
  createdAt: text("created_at").notNull(),
});

export const notifications = sqliteTable("notifications", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sortOrder: integer("sort_order").notNull().default(0),
  name: text("name").notNull(),
  type: text("type").notNull(),
  enabled: integer("enabled").notNull().default(1),
  notifyOn: text("notify_on").notNull().default('["updates","appUpdates"]'),
  systemIds: text("system_ids"),
  config: text("config").notNull(),
  schedule: text("schedule"),
  pendingEvents: text("pending_events"),
  lastSentAt: text("last_sent_at"),
  lastAppVersionNotified: text("last_app_version_notified"),
  lastDeliveryStatus: text("last_delivery_status"),
  lastDeliveryAt: text("last_delivery_at"),
  lastDeliveryCode: integer("last_delivery_code"),
  lastDeliveryMessage: text("last_delivery_message"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(datetime('now'))`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`(datetime('now'))`),
});

export const notificationDeliveredUpdates = sqliteTable(
  "notification_delivered_updates",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    notificationId: integer("notification_id")
      .notNull()
      .references(() => notifications.id, { onDelete: "cascade" }),
    systemId: integer("system_id")
      .notNull()
      .references(() => systems.id, { onDelete: "cascade" }),
    pkgManager: text("pkg_manager").notNull(),
    packageName: text("package_name").notNull(),
    newVersion: text("new_version").notNull(),
    deliveredAt: text("delivered_at")
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [
    unique().on(
      table.notificationId,
      table.systemId,
      table.pkgManager,
      table.packageName,
      table.newVersion,
    ),
  ],
);
