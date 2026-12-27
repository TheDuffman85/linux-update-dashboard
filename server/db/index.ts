import BetterSqlite3 from "better-sqlite3";
import cronstrue from "cronstrue";
import {
  drizzle,
  type BetterSQLite3Database,
} from "drizzle-orm/better-sqlite3";
import { and, eq, sql } from "drizzle-orm";
import { mkdirSync } from "fs";
import { dirname } from "path";
import { getEncryptor } from "../security";
import { OIDC_ISSUER_ENV_VAR } from "../auth/oidc-settings";
import * as schema from "./schema";
import {
  getAptAutoHideKeptBackUpdates,
  normalizeCustomPackageManagerConfigEntriesForManager,
  parsePackageManagerConfigs,
  serializePackageManagerConfigs,
  type CustomPackageManagerConfigDefinition,
} from "../package-manager-configs";
import { BUILTIN_PACKAGE_MANAGERS } from "../../shared/package-managers";
import {
  countServicesNeedingRestart,
  parseServiceRestartInfo,
  parseServiceRestartSkipPatterns,
  resolveServiceSkipPatterns,
} from "../../shared/service-restart";

type SqliteClient = BetterSqlite3.Database;

let _db: BetterSQLite3Database<typeof schema> | null = null;
let _sqlite: SqliteClient | null = null;
const SYSTEMS_CONNECTION_UNIQUE_INDEX = "systems_connection_identity_idx";

export function isSystemConnectionUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error &&
    error.message.includes("UNIQUE constraint failed") &&
    (error.message.includes("systems.hostname, systems.port, systems.username") ||
      error.message.includes(SYSTEMS_CONNECTION_UNIQUE_INDEX));
}

const DEFAULT_SETTINGS = [
  {
    key: "cache_duration_hours",
    value: "12",
    description:
      "How long to reuse update check results before they are considered stale (hours, 0 disables cache reuse)",
  },
  {
    key: "check_interval_minutes",
    value: "15",
    description:
      "How often the scheduler scans for systems with expired cached results (minutes)",
  },
  {
    key: "activity_history_limit",
    value: "20",
    description:
      "How many recent activity history entries to keep per system; older entries are deleted and the same limit is shown in the UI",
  },
  {
    key: "distro_eol_detection_enabled",
    value: "true",
    description:
      "Compare each system's distribution release with the lifecycle catalog and warn before end of life",
  },
  {
    key: "distro_eol_warning_days",
    value: "180",
    description:
      "How many days before a distribution end-of-life date to show warnings",
  },
  {
    key: "concurrent_connections",
    value: "5",
    description: "Max simultaneous SSH connections",
  },
  {
    key: "ssh_timeout_seconds",
    value: "30",
    description: "SSH connection timeout (seconds)",
  },
  {
    key: "cmd_timeout_seconds",
    value: "120",
    description: "SSH command execution timeout (seconds)",
  },
  {
    key: "show_service_restart_banner",
    value: "true",
    description:
      "Offer service restart detection on systems that have not enabled it",
  },
  {
    key: "custom_links_enabled",
    value: "true",
    description:
      "Offer custom links on the dashboard cards and system pages",
  },
  {
    key: "enable_root_user_check",
    value: "true",
    description:
      "Show least-privilege guidance when a system connects over SSH as root",
  },
  {
    key: "oidc_issuer",
    value: "",
    description: "OIDC provider issuer URL",
  },
  {
    key: "oidc_client_id",
    value: "",
    description: "OIDC client ID",
  },
  {
    key: "oidc_client_secret",
    value: "",
    description: "OIDC client secret (encrypted)",
  },
  {
    key: "oidc_scope",
    value: "openid profile email",
    description: "OIDC scopes requested during sign-in (space separated, must include openid)",
  },
  {
    key: "oidc_groups_claim",
    value: "groups",
    description: "OIDC claim that contains the user's groups",
  },
  {
    key: "oidc_admin_groups",
    value: "",
    description: "Comma-separated OIDC groups that receive admin access",
  },
  {
    key: "oidc_read_only_groups",
    value: "",
    description: "Comma-separated OIDC groups that receive read-only access",
  },
  {
    key: "oidc_unmatched_role",
    value: "deny",
    description:
      "Access for OIDC users that match no configured group: deny, admin, or read-only",
  },
  {
    key: "oidc_end_session",
    value: "false",
    description:
      "Also sign out of the OIDC provider when an SSO user logs out (RP-initiated logout)",
  },
  {
    key: "oidc_backchannel_logout",
    value: "false",
    description:
      "Accept OIDC back-channel logout notifications so signing out at the provider ends dashboard sessions",
  },
  {
    key: "oidc_auto_link_username",
    value: "false",
    description:
      "Link SSO sign-ins to existing local accounts with the same username, without verifying ownership",
  },
  {
    key: "oidc_auto_login",
    value: "false",
    description:
      "Redirect the login page straight to the OIDC provider while password login is disabled",
  },
  {
    key: "disable_password_login",
    value: "false",
    description: "Disable password-based login",
  },
  {
    key: "language",
    value: "browser",
    description:
      "UI language preference; browser uses the client browser language when available",
  },
  {
    key: "time_format",
    value: "browser",
    description:
      "UI time format preference; browser uses the client browser preference",
  },
];

const SCHEDULE_REFRESH_MIGRATION_KEY = "schedules_refresh_migrated";
const NOTIFICATION_SCHEDULE_MIGRATION_KEY =
  "notification_digest_schedules_migrated";
const HIDDEN_UPDATE_HIDE_REASON_MIGRATION_KEY =
  "hidden_update_hide_reason_migrated";
const BUILTIN_DEB_GET_MIGRATION_KEY = "builtin_deb_get_name_migrated";
const KNOWN_PINS_MIGRATION_KEY = "known_pins_migrated";
const KNOWN_BUILTIN_MANAGERS_KEY = "known_builtin_package_managers";
const OIDC_END_SESSION_DEFAULT_MIGRATION_KEY =
  "oidc_end_session_default_migrated";
const MAX_SCHEDULE_NAME_LENGTH = 100;

// Replaces the read-only/read-write choice of API tokens with permission lists.
// The list is what read/write tokens could do at the time and must stay as it is.
function migrateApiTokenAccessToPermissions(sqlite: BetterSqlite3.Database): void {
  const columns = sqlite.prepare("PRAGMA table_info(api_tokens)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "read_only")) return;

  sqlite.transaction(() => {
    sqlite
      .prepare(
        `UPDATE api_tokens
         SET permissions = CASE WHEN read_only = 0 THEN ? ELSE '[]' END
         WHERE permissions IS NULL OR (read_only = 0 AND permissions = '[]')`,
      )
      .run(JSON.stringify(["updates:check", "updates:apply", "systems:organize", "systems:remove"]));
    sqlite.exec("ALTER TABLE api_tokens DROP COLUMN read_only");
  })();
}

export function initDatabase(
  dbPath: string,
): BetterSQLite3Database<typeof schema> {
  mkdirSync(dirname(dbPath), { recursive: true });

  _sqlite = new BetterSqlite3(dbPath);
  _sqlite.exec("PRAGMA journal_mode=WAL");
  _sqlite.exec("PRAGMA foreign_keys=ON");
  const hadLegacyUpgradeGroups = sqliteHasTable(_sqlite, "upgrade_groups");

  _db = drizzle(_sqlite, { schema });

  // Create tables
  _db.run(sql`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT,
    totp_secret TEXT,
    totp_enabled INTEGER NOT NULL DEFAULT 0,
    last_totp_step INTEGER,
    session_version INTEGER NOT NULL DEFAULT 0,
    auth_provider TEXT NOT NULL DEFAULT 'password',
    oidc_issuer TEXT,
    oidc_subject TEXT,
    is_admin INTEGER NOT NULL DEFAULT 0,
    role TEXT NOT NULL DEFAULT 'admin',
    disabled INTEGER NOT NULL DEFAULT 0,
    password_change_required INTEGER NOT NULL DEFAULT 0,
    oidc_linked_at TEXT,
    oidc_link_method TEXT,
    oidc_username TEXT,
    oidc_role TEXT,
    oidc_session_version INTEGER NOT NULL DEFAULT 0,
    oidc_auto_link_blocked INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS user_preferences (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (user_id, key)
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS revoked_sessions (
    session_id TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS oidc_revoked_sessions (
    issuer TEXT NOT NULL,
    session_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (issuer, session_id)
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS oidc_processed_logouts (
    issuer TEXT NOT NULL,
    token_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (issuer, token_id)
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS oidc_logout_versions (
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    version INTEGER NOT NULL,
    PRIMARY KEY (issuer, subject)
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS webauthn_credentials (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    credential_id TEXT NOT NULL UNIQUE,
    public_key TEXT NOT NULL,
    sign_count INTEGER NOT NULL DEFAULT 0,
    transports TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS credentials (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    api_access INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  migrateCredentialsTable();

  _db.run(sql`CREATE TABLE IF NOT EXISTS dashboard_groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    update_priority INTEGER NOT NULL DEFAULT 1,
    color TEXT,
    pre_upgrade_script_id TEXT,
    pre_upgrade_system_id INTEGER REFERENCES systems(id) ON DELETE SET NULL,
    pre_upgrade_all_systems INTEGER NOT NULL DEFAULT 0,
    post_upgrade_script_id TEXT,
    post_upgrade_system_id INTEGER REFERENCES systems(id) ON DELETE SET NULL,
    post_upgrade_all_systems INTEGER NOT NULL DEFAULT 0,
    post_upgrade_pending_at TEXT,
    post_upgrade_pending_systems TEXT,
    upgrade_unknown_systems TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS systems (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    name TEXT NOT NULL,
    hostname TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 22,
    credential_id INTEGER REFERENCES credentials(id) ON DELETE RESTRICT,
    proxy_jump_system_id INTEGER REFERENCES systems(id) ON DELETE RESTRICT,
    auth_type TEXT NOT NULL DEFAULT 'password',
    username TEXT NOT NULL,
    encrypted_password TEXT,
    encrypted_private_key TEXT,
    encrypted_key_passphrase TEXT,
    encrypted_sudo_password TEXT,
    host_key_verification_enabled INTEGER NOT NULL DEFAULT 1,
    trusted_host_key TEXT,
    trusted_host_key_algorithm TEXT,
    trusted_host_key_fingerprint_sha256 TEXT,
    host_key_trusted_at TEXT,
    pkg_manager TEXT,
    detected_pkg_managers TEXT,
    disabled_pkg_managers TEXT,
    pkg_manager_configs TEXT,
    pkg_manager_secret_refs TEXT,
    auto_hide_kept_back_updates INTEGER NOT NULL DEFAULT 0,
    os_id TEXT,
    os_id_like TEXT,
    os_name TEXT,
    os_version TEXT,
    os_version_codename TEXT,
    kernel TEXT,
    hostname_remote TEXT,
    uptime TEXT,
    uptime_seconds REAL,
    arch TEXT,
    cpu_cores TEXT,
    memory TEXT,
    disk TEXT,
    exclude_from_upgrade_all INTEGER NOT NULL DEFAULT 0,
    dashboard_group_id INTEGER REFERENCES dashboard_groups(id) ON DELETE SET NULL,
    dashboard_order INTEGER NOT NULL DEFAULT 0,
    update_priority INTEGER NOT NULL DEFAULT 1,
    hidden INTEGER NOT NULL DEFAULT 0,
    needs_reboot INTEGER NOT NULL DEFAULT 0,
    boot_id TEXT,
    reboot_dismissed_boot_id TEXT,
    reboot_dismissed_uptime_seconds REAL,
    reboot_dismissed_at TEXT,
    os_lifecycle_dismissed_key TEXT,
    os_lifecycle_dismissed_at TEXT,
    root_user_banner_dismissed INTEGER NOT NULL DEFAULT 0,
    root_user_banner_dismissed_host_key_fingerprint_sha256 TEXT,
    repository_source_editing_enabled INTEGER NOT NULL DEFAULT 0,
    system_info_updated_at TEXT,
    is_reachable INTEGER NOT NULL DEFAULT 0,
    last_seen_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_notified_hash TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS update_cache (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    system_id INTEGER NOT NULL REFERENCES systems(id) ON DELETE CASCADE,
    pkg_manager TEXT NOT NULL,
    package_name TEXT NOT NULL,
    current_version TEXT,
    new_version TEXT NOT NULL,
    current_version_label TEXT,
    new_version_label TEXT,
    architecture TEXT,
    repository TEXT,
    is_security INTEGER NOT NULL DEFAULT 0,
    is_kept_back INTEGER NOT NULL DEFAULT 0,
    cached_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(system_id, pkg_manager, package_name)
  )`);
  addColumnIfMissing("update_cache", "current_version_label", "TEXT");
  addColumnIfMissing("update_cache", "new_version_label", "TEXT");

  _db.run(sql`CREATE TABLE IF NOT EXISTS installed_package_cache (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    system_id INTEGER NOT NULL REFERENCES systems(id) ON DELETE CASCADE,
    pkg_manager TEXT NOT NULL,
    package_name TEXT NOT NULL,
    current_version TEXT NOT NULL,
    architecture TEXT,
    repository TEXT,
    summary TEXT,
    cached_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(system_id, pkg_manager, package_name, architecture)
  )`);
  addColumnIfMissing("installed_package_cache", "summary", "TEXT");

  _db.run(sql`CREATE TABLE IF NOT EXISTS hidden_updates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    system_id INTEGER NOT NULL REFERENCES systems(id) ON DELETE CASCADE,
    pkg_manager TEXT NOT NULL,
    package_name TEXT NOT NULL,
    current_version TEXT,
    new_version TEXT NOT NULL,
    current_version_label TEXT,
    new_version_label TEXT,
    architecture TEXT,
    repository TEXT,
    is_security INTEGER NOT NULL DEFAULT 0,
    is_kept_back INTEGER NOT NULL DEFAULT 0,
    hide_reason TEXT NOT NULL DEFAULT 'manual',
    active INTEGER NOT NULL DEFAULT 1,
    last_matched_at TEXT NOT NULL DEFAULT (datetime('now')),
    inactive_since TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(system_id, pkg_manager, package_name, new_version)
  )`);
  addColumnIfMissing("hidden_updates", "current_version_label", "TEXT");
  addColumnIfMissing("hidden_updates", "new_version_label", "TEXT");

  _db.run(sql`CREATE TABLE IF NOT EXISTS known_pins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    system_id INTEGER NOT NULL REFERENCES systems(id) ON DELETE CASCADE,
    pkg_manager TEXT NOT NULL,
    package_name TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(system_id, pkg_manager, package_name)
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS package_manager_issues (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    system_id INTEGER NOT NULL REFERENCES systems(id) ON DELETE CASCADE,
    pkg_manager TEXT NOT NULL,
    issue_key TEXT NOT NULL,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    repair_command TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    dismissed_boot_id TEXT,
    dismissed_uptime_seconds REAL,
    dismissed_at TEXT,
    detected_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
    resolved_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(system_id, pkg_manager, issue_key)
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS update_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    system_id INTEGER NOT NULL REFERENCES systems(id) ON DELETE CASCADE,
    action TEXT NOT NULL,
    pkg_manager TEXT NOT NULL,
    package_count INTEGER,
    packages TEXT,
    command TEXT,
    steps TEXT,
    status TEXT NOT NULL,
    output TEXT,
    error TEXT,
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    completed_at TEXT
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS upgrade_batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    status TEXT NOT NULL DEFAULT 'queued',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    started_at TEXT,
    completed_at TEXT
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS upgrade_batch_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id INTEGER NOT NULL REFERENCES upgrade_batches(id) ON DELETE CASCADE,
    system_id INTEGER NOT NULL REFERENCES systems(id) ON DELETE CASCADE,
    group_id INTEGER REFERENCES dashboard_groups(id) ON DELETE SET NULL,
    group_sort_order INTEGER NOT NULL DEFAULT 0,
    system_sort_order INTEGER NOT NULL DEFAULT 0,
    default_upgrade_mode_override TEXT,
    status TEXT NOT NULL DEFAULT 'queued',
    command TEXT,
    pkg_manager TEXT NOT NULL DEFAULT 'system',
    history_id INTEGER REFERENCES update_history(id) ON DELETE SET NULL,
    current_pkg_manager TEXT,
    current_command TEXT,
    remote_pid INTEGER,
    remote_log_file TEXT,
    remote_exit_file TEXT,
    remote_script_file TEXT,
    pre_upgrade_update_count INTEGER,
    error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    started_at TEXT,
    completed_at TEXT
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    description TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    notify_on TEXT NOT NULL DEFAULT '["updates","appUpdates"]',
    system_ids TEXT,
    config TEXT NOT NULL,
    schedule TEXT,
    pending_events TEXT,
    last_sent_at TEXT,
    last_app_version_notified TEXT,
    last_delivery_status TEXT,
    last_delivery_at TEXT,
    last_delivery_code INTEGER,
    last_delivery_message TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS schedules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    system_ids TEXT,
    config TEXT NOT NULL,
    last_started_at TEXT,
    last_run_at TEXT,
    last_run_status TEXT,
    last_run_message TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS notification_delivered_updates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    notification_id INTEGER NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
    system_id INTEGER NOT NULL REFERENCES systems(id) ON DELETE CASCADE,
    pkg_manager TEXT NOT NULL,
    package_name TEXT NOT NULL,
    new_version TEXT NOT NULL,
    delivered_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(notification_id, system_id, pkg_manager, package_name, new_version)
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS api_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT,
    token_hash TEXT NOT NULL UNIQUE,
    permissions TEXT NOT NULL DEFAULT '[]',
    role_source TEXT NOT NULL DEFAULT 'local',
    expires_at TEXT,
    last_used_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS telegram_bot (
    id INTEGER PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1,
    encrypted_token TEXT,
    username TEXT,
    commands_enabled INTEGER NOT NULL DEFAULT 0,
    upgrades_enabled INTEGER NOT NULL DEFAULT 0,
    access_days INTEGER,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  addColumnIfMissing("telegram_bot", "enabled", "INTEGER NOT NULL DEFAULT 1");

  _db.run(sql`CREATE TABLE IF NOT EXISTS telegram_links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    telegram_user_id TEXT NOT NULL UNIQUE,
    name TEXT,
    username TEXT,
    role_source TEXT NOT NULL DEFAULT 'local',
    permissions TEXT NOT NULL DEFAULT '[]',
    system_ids TEXT,
    migrated INTEGER NOT NULL DEFAULT 0,
    linked_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_active_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS mqtt_brokers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    enabled INTEGER NOT NULL DEFAULT 1,
    url TEXT NOT NULL,
    username TEXT,
    encrypted_password TEXT,
    client_id TEXT,
    keepalive_seconds INTEGER NOT NULL DEFAULT 60,
    connect_timeout_ms INTEGER NOT NULL DEFAULT 10000,
    qos INTEGER NOT NULL DEFAULT 1
  )`);
  addColumnIfMissing("mqtt_brokers", "enabled", "INTEGER NOT NULL DEFAULT 1");

  _db.run(sql`CREATE TABLE IF NOT EXISTS home_assistant_devices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    broker_id INTEGER NOT NULL REFERENCES mqtt_brokers(id),
    name TEXT NOT NULL,
    channel_name TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    discovery_enabled INTEGER NOT NULL DEFAULT 1,
    discovery_prefix TEXT NOT NULL,
    base_topic TEXT NOT NULL,
    publish_app INTEGER NOT NULL DEFAULT 1,
    system_ids TEXT,
    publish_packages INTEGER NOT NULL DEFAULT 1,
    publish_connection_details INTEGER NOT NULL DEFAULT 0,
    commands_enabled INTEGER NOT NULL DEFAULT 0,
    payload_install TEXT NOT NULL,
    published_topics TEXT
  )`);
  // Before, systems were only published for Home Assistant.
  if (addColumnIfMissing("home_assistant_devices", "discovery_enabled", "INTEGER NOT NULL DEFAULT 1")) {
    _db.run(sql`UPDATE home_assistant_devices SET discovery_enabled = enabled`);
  }

  _db.run(sql`CREATE TABLE IF NOT EXISTS mqtt_cleanups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id INTEGER NOT NULL,
    url TEXT NOT NULL,
    username TEXT,
    encrypted_password TEXT,
    client_id TEXT,
    keepalive_seconds INTEGER NOT NULL,
    connect_timeout_ms INTEGER NOT NULL,
    qos INTEGER NOT NULL,
    topics TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS custom_package_managers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    parser_config TEXT,
    config_entries TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS custom_scripts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    description TEXT,
    type TEXT NOT NULL,
    operation TEXT NOT NULL,
    pkg_manager TEXT,
    is_default INTEGER NOT NULL DEFAULT 0,
    steps TEXT NOT NULL,
    parser_config TEXT,
    system_info_config TEXT,
    output_rules TEXT,
    source_script_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS system_script_overrides (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    system_id INTEGER NOT NULL REFERENCES systems(id) ON DELETE CASCADE,
    operation_key TEXT NOT NULL,
    script_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(system_id, operation_key)
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS custom_links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    description TEXT,
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  // Migration: custom links were sorted by name before they could be reordered.
  if (addColumnIfMissing("custom_links", "sort_order", "INTEGER NOT NULL DEFAULT 0")) {
    _db.run(sql`
      UPDATE custom_links
      SET sort_order = (
        SELECT count(*) FROM custom_links AS earlier
        WHERE earlier.name COLLATE NOCASE < custom_links.name COLLATE NOCASE
          OR (earlier.name COLLATE NOCASE = custom_links.name COLLATE NOCASE AND earlier.id < custom_links.id)
      )
    `);
  }

  _db.run(sql`CREATE TABLE IF NOT EXISTS system_custom_links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    system_id INTEGER NOT NULL REFERENCES systems(id) ON DELETE CASCADE,
    link_id INTEGER NOT NULL REFERENCES custom_links(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL,
    UNIQUE(system_id, link_id)
  )`);

  _db.run(sql`CREATE TABLE IF NOT EXISTS system_custom_link_order (
    system_id INTEGER NOT NULL REFERENCES systems(id) ON DELETE CASCADE,
    link_id INTEGER NOT NULL REFERENCES custom_links(id) ON DELETE CASCADE,
    sort_order INTEGER NOT NULL,
    PRIMARY KEY(system_id, link_id)
  )`);

  addColumnIfMissing("users", "totp_secret", "TEXT");
  addColumnIfMissing("users", "totp_enabled", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("users", "last_totp_step", "INTEGER");
  addColumnIfMissing("users", "session_version", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("users", "auth_provider", "TEXT NOT NULL DEFAULT 'password'");
  addColumnIfMissing("users", "oidc_issuer", "TEXT");
  addColumnIfMissing("users", "oidc_subject", "TEXT");
  addColumnIfMissing("users", "role", "TEXT NOT NULL DEFAULT 'admin'");
  addColumnIfMissing("users", "disabled", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("users", "password_change_required", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("users", "oidc_linked_at", "TEXT");
  addColumnIfMissing("users", "oidc_link_method", "TEXT");
  addColumnIfMissing("users", "oidc_username", "TEXT");
  addColumnIfMissing("users", "oidc_role", "TEXT");
  addColumnIfMissing("users", "oidc_session_version", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("users", "oidc_auto_link_blocked", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("api_tokens", "role_source", "TEXT NOT NULL DEFAULT 'local'");
  addColumnIfMissing("api_tokens", "permissions", "TEXT NOT NULL DEFAULT '[]'");
  migrateApiTokenAccessToPermissions(_sqlite);
  _db.run(sql`
    CREATE UNIQUE INDEX IF NOT EXISTS users_oidc_identity_idx
    ON users(oidc_issuer, oidc_subject)
    WHERE oidc_issuer IS NOT NULL AND oidc_subject IS NOT NULL
  `);

  addColumnIfMissing("custom_package_managers", "config_entries", "TEXT");
  addColumnIfMissing("custom_package_managers", "enabled", "INTEGER NOT NULL DEFAULT 1");
  addColumnIfMissing("custom_scripts", "is_default", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("custom_scripts", "output_rules", "TEXT");
  // One default per operation scope. Custom actions are left out: for them the default
  // means "offered on every system", and any number of actions can be.
  _db.run(sql`DROP INDEX IF EXISTS custom_scripts_default_scope_idx`);
  _db.run(sql`CREATE UNIQUE INDEX IF NOT EXISTS custom_scripts_default_scope_v2_idx
    ON custom_scripts (type, COALESCE(pkg_manager, 'system'), operation)
    WHERE is_default = 1 AND operation <> 'custom_action'`);

  // Migration: add command column to existing databases
  addColumnIfMissing("update_history", "command", "TEXT");
  addColumnIfMissing("update_history", "steps", "TEXT");

  // Migration: add per-system package manager detection columns
  addColumnIfMissing("systems", "detected_pkg_managers", "TEXT");
  addColumnIfMissing("systems", "disabled_pkg_managers", "TEXT");
  addColumnIfMissing("systems", "pkg_manager_configs", "TEXT");
  addColumnIfMissing("systems", "pkg_manager_secret_refs", "TEXT");

  // Migration: add sudo password column
  addColumnIfMissing("systems", "encrypted_sudo_password", "TEXT");
  addColumnIfMissing(
    "systems",
    "credential_id",
    "INTEGER REFERENCES credentials(id) ON DELETE RESTRICT",
  );
  const systemColumns = _sqlite
    .prepare("PRAGMA table_info(systems)")
    .all() as Array<{ name?: string }>;
  const hasProxyJumpSystemId = systemColumns.some(
    (column) => column.name === "proxy_jump_system_id",
  );
  const hasHostKeyVerificationEnabled = systemColumns.some(
    (column) => column.name === "host_key_verification_enabled",
  );
  const hasTrustedHostKey = systemColumns.some(
    (column) => column.name === "trusted_host_key",
  );
  const hasTrustedHostKeyAlgorithm = systemColumns.some(
    (column) => column.name === "trusted_host_key_algorithm",
  );
  const hasTrustedHostKeyFingerprintSha256 = systemColumns.some(
    (column) => column.name === "trusted_host_key_fingerprint_sha256",
  );
  const hasHostKeyTrustedAt = systemColumns.some(
    (column) => column.name === "host_key_trusted_at",
  );
  const hasIgnoreKeptBackPackages = systemColumns.some(
    (column) => column.name === "ignore_kept_back_packages",
  );
  const hasAutoHideKeptBackUpdates = systemColumns.some(
    (column) => column.name === "auto_hide_kept_back_updates",
  );

  if (!hasProxyJumpSystemId) {
    _db.run(
      sql`ALTER TABLE systems ADD COLUMN proxy_jump_system_id INTEGER REFERENCES systems(id) ON DELETE RESTRICT`,
    );
  }
  if (!hasHostKeyVerificationEnabled) {
    _db.run(
      sql`ALTER TABLE systems ADD COLUMN host_key_verification_enabled INTEGER NOT NULL DEFAULT 1`,
    );
    _db.run(sql`UPDATE systems SET host_key_verification_enabled = 0`);
  }
  if (!hasTrustedHostKey) {
    _db.run(sql`ALTER TABLE systems ADD COLUMN trusted_host_key TEXT`);
  }
  if (!hasTrustedHostKeyAlgorithm) {
    _db.run(
      sql`ALTER TABLE systems ADD COLUMN trusted_host_key_algorithm TEXT`,
    );
  }
  if (!hasTrustedHostKeyFingerprintSha256) {
    _db.run(
      sql`ALTER TABLE systems ADD COLUMN trusted_host_key_fingerprint_sha256 TEXT`,
    );
  }
  if (!hasHostKeyTrustedAt) {
    _db.run(sql`ALTER TABLE systems ADD COLUMN host_key_trusted_at TEXT`);
  }
  addColumnIfMissing("systems", "pkg_manager", "TEXT");
  addColumnIfMissing("systems", "os_id", "TEXT");
  addColumnIfMissing("systems", "os_id_like", "TEXT");
  addColumnIfMissing("systems", "os_name", "TEXT");
  addColumnIfMissing("systems", "os_version", "TEXT");
  addColumnIfMissing("systems", "os_version_codename", "TEXT");
  addColumnIfMissing("systems", "kernel", "TEXT");
  addColumnIfMissing("systems", "hostname_remote", "TEXT");
  addColumnIfMissing("systems", "uptime", "TEXT");
  addColumnIfMissing("systems", "uptime_seconds", "REAL");
  addColumnIfMissing("systems", "arch", "TEXT");
  addColumnIfMissing("systems", "cpu_cores", "TEXT");
  addColumnIfMissing("systems", "memory", "TEXT");
  addColumnIfMissing("systems", "disk", "TEXT");
  addColumnIfMissing("systems", "auto_hide_kept_back_updates", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("systems", "system_info_updated_at", "TEXT");
  addColumnIfMissing("systems", "is_reachable", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("systems", "last_seen_at", "TEXT");

  // Migration: add notification tracking column
  addColumnIfMissing("systems", "last_notified_hash", "TEXT");

  // Migration: add reboot required tracking column
  addColumnIfMissing("systems", "needs_reboot", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("systems", "boot_id", "TEXT");
  addColumnIfMissing("systems", "reboot_dismissed_boot_id", "TEXT");
  addColumnIfMissing("systems", "reboot_dismissed_uptime_seconds", "REAL");
  addColumnIfMissing("systems", "reboot_dismissed_at", "TEXT");
  addColumnIfMissing("systems", "os_lifecycle_dismissed_key", "TEXT");
  addColumnIfMissing("systems", "os_lifecycle_dismissed_at", "TEXT");
  addColumnIfMissing("systems", "root_user_banner_dismissed", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("systems", "root_user_banner_dismissed_host_key_fingerprint_sha256", "TEXT");
  addColumnIfMissing("systems", "repository_source_editing_enabled", "INTEGER NOT NULL DEFAULT 0");
  // Migration: add notification schedule columns
  addColumnIfMissing("notifications", "schedule", "TEXT");
  addColumnIfMissing("notifications", "pending_events", "TEXT");
  addColumnIfMissing("notifications", "last_sent_at", "TEXT");
  addColumnIfMissing("notifications", "last_app_version_notified", "TEXT");
  addColumnIfMissing("notifications", "last_delivery_status", "TEXT");
  addColumnIfMissing("notifications", "last_delivery_at", "TEXT");
  addColumnIfMissing("notifications", "last_delivery_code", "INTEGER");
  addColumnIfMissing("notifications", "last_delivery_message", "TEXT");

  addColumnIfMissing("update_cache", "is_kept_back", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("hidden_updates", "is_kept_back", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("hidden_updates", "hide_reason", "TEXT NOT NULL DEFAULT 'manual'");

  // Migration: add passkey name column
  addColumnIfMissing("webauthn_credentials", "name", "TEXT");

  // Migration: API tokens may only use credentials an administrator allowed
  addColumnIfMissing("credentials", "api_access", "INTEGER NOT NULL DEFAULT 0");

  // Migration: add persisted credential ordering
  addColumnIfMissing("credentials", "sort_order", "INTEGER NOT NULL DEFAULT 0");
  _db.run(sql`
    WITH ordered AS (
      SELECT id, ROW_NUMBER() OVER (ORDER BY name, id) - 1 AS row_num
      FROM credentials
    )
    UPDATE credentials
    SET sort_order = (
      SELECT row_num
      FROM ordered
      WHERE ordered.id = credentials.id
    )
    WHERE sort_order = 0
      AND (SELECT coalesce(max(sort_order), 0) FROM credentials) = 0
      AND (SELECT count(*) FROM credentials) > 1
      AND EXISTS (
        SELECT 1
        FROM ordered
        WHERE ordered.id = credentials.id
          AND ordered.row_num <> 0
      )
  `);

  // Migration: add exclude from upgrade-all flag
  addColumnIfMissing("systems", "exclude_from_upgrade_all", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("systems", "hidden", "INTEGER NOT NULL DEFAULT 0");

  // Migration: add persisted system ordering
  addColumnIfMissing("systems", "sort_order", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(
    "systems",
    "dashboard_group_id",
    "INTEGER REFERENCES dashboard_groups(id) ON DELETE SET NULL",
  );
  const addedDashboardOrderColumn = addColumnIfMissing("systems", "dashboard_order", "INTEGER NOT NULL DEFAULT 0");
  if (addedDashboardOrderColumn) {
    _db.run(sql`
      WITH ordered AS (
        SELECT id, ROW_NUMBER() OVER (ORDER BY name, id) AS row_num
        FROM systems
      )
      UPDATE systems
      SET dashboard_order = (
        SELECT row_num
        FROM ordered
        WHERE ordered.id = systems.id
      )
    `);
  }
  // Systems at the same priority run in parallel within their dashboard group.
  // Defaulting existing systems to 1 preserves the previous parallel behavior.
  addColumnIfMissing("systems", "update_priority", "INTEGER NOT NULL DEFAULT 1");
  _db.run(sql`
    UPDATE systems
    SET update_priority = min(99, max(0, update_priority))
    WHERE update_priority < 0 OR update_priority > 99
  `);
  migrateLegacyUpgradeGroups(
    hadLegacyUpgradeGroups,
    hasIgnoreKeptBackPackages,
    hasAutoHideKeptBackUpdates,
  );
  // Keep the execution order users had before dashboard order and update
  // priority became independent settings.
  const addedDashboardGroupUpdatePriority = addColumnIfMissing("dashboard_groups", "update_priority", "INTEGER NOT NULL DEFAULT 1");
  if (addedDashboardGroupUpdatePriority) {
    _db.run(sql`
      UPDATE dashboard_groups
      SET update_priority = min(99, max(1, sort_order + 1))
    `);
  }
  _db.run(sql`
    UPDATE dashboard_groups
    SET update_priority = min(99, max(0, update_priority))
    WHERE update_priority < 0 OR update_priority > 99
  `);
  _db.run(sql`
    INSERT INTO settings (key, value, description)
    SELECT
      'dashboard_ungrouped_update_priority',
      CAST(min(99, max(1,
        CAST(COALESCE(
          (SELECT value FROM settings WHERE key = 'dashboard_ungrouped_sort_order'),
          (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM dashboard_groups)
        ) AS INTEGER) + 1
      )) AS TEXT),
      'Update priority of the implicit Ungrouped dashboard group'
    WHERE NOT EXISTS (
      SELECT 1 FROM settings WHERE key = 'dashboard_ungrouped_update_priority'
    )
  `);
  _db.run(sql`
    UPDATE settings
    SET value = CAST(min(99, max(0, CAST(value AS INTEGER))) AS TEXT)
    WHERE key = 'dashboard_ungrouped_update_priority'
      AND CAST(value AS INTEGER) NOT BETWEEN 0 AND 99
  `);
  migrateSystemsTableShape(
    hasIgnoreKeptBackPackages,
    hasAutoHideKeptBackUpdates,
  );
  _db.run(sql`
    WITH ordered AS (
      SELECT id, ROW_NUMBER() OVER (ORDER BY name, id) - 1 AS row_num
      FROM systems
    )
    UPDATE systems
    SET sort_order = (
      SELECT row_num
      FROM ordered
      WHERE ordered.id = systems.id
    )
    WHERE sort_order = 0
      AND (SELECT coalesce(max(sort_order), 0) FROM systems) = 0
      AND (SELECT count(*) FROM systems) > 1
      AND EXISTS (
        SELECT 1
        FROM ordered
        WHERE ordered.id = systems.id
          AND ordered.row_num <> 0
      )
  `);

  // Migration: add persisted notification ordering
  addColumnIfMissing("notifications", "sort_order", "INTEGER NOT NULL DEFAULT 0");
  _db.run(sql`
    WITH ordered AS (
      SELECT id, ROW_NUMBER() OVER (ORDER BY name, id) - 1 AS row_num
      FROM notifications
    )
    UPDATE notifications
    SET sort_order = (
      SELECT row_num
      FROM ordered
      WHERE ordered.id = notifications.id
    )
    WHERE sort_order = 0
      AND (SELECT coalesce(max(sort_order), 0) FROM notifications) = 0
      AND (SELECT count(*) FROM notifications) > 1
      AND EXISTS (
        SELECT 1
        FROM ordered
        WHERE ordered.id = notifications.id
          AND ordered.row_num <> 0
      )
  `);

  // Migration: strip ntfyPriority from ntfy notification configs (priority is now automatic)
  _db.run(sql`UPDATE notifications SET config = json_remove(config, '$.ntfyPriority')
    WHERE type = 'ntfy' AND json_extract(config, '$.ntfyPriority') IS NOT NULL`);

  // Migration: add schedule runtime columns
  addColumnIfMissing("schedules", "sort_order", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("schedules", "system_ids", "TEXT");
  addColumnIfMissing("schedules", "last_started_at", "TEXT");
  addColumnIfMissing("schedules", "last_run_at", "TEXT");
  addColumnIfMissing("schedules", "last_run_status", "TEXT");
  addColumnIfMissing("schedules", "last_run_message", "TEXT");

  // Set while a post-upgrade script still has to run, so one that never ran
  // stays visible across restarts.
  addColumnIfMissing("systems", "post_upgrade_pending_at", "TEXT");

  // Lets a batch reattach to a pre- or post-upgrade script after a restart.
  addColumnIfMissing("upgrade_batch_items", "hook_progress", "TEXT");

  // Keeps a failed script holding later priorities across a restart.
  addColumnIfMissing("upgrade_batch_items", "hook_failed", "INTEGER NOT NULL DEFAULT 0");

  // Group scripts: each group can run a pre- and a post-upgrade script on a chosen
  // system around its upgrades in a batch, which runs them as extra batch items.
  addColumnIfMissing("dashboard_groups", "pre_upgrade_script_id", "TEXT");
  addColumnIfMissing(
    "dashboard_groups",
    "pre_upgrade_system_id",
    "INTEGER REFERENCES systems(id) ON DELETE SET NULL",
  );
  addColumnIfMissing("dashboard_groups", "post_upgrade_script_id", "TEXT");
  addColumnIfMissing(
    "dashboard_groups",
    "post_upgrade_system_id",
    "INTEGER REFERENCES systems(id) ON DELETE SET NULL",
  );
  addColumnIfMissing("dashboard_groups", "post_upgrade_pending_at", "TEXT");
  addColumnIfMissing("dashboard_groups", "post_upgrade_pending_systems", "TEXT");
  addColumnIfMissing("dashboard_groups", "upgrade_unknown_systems", "TEXT");
  addColumnIfMissing("upgrade_batch_items", "kind", "TEXT NOT NULL DEFAULT 'upgrade'");
  addColumnIfMissing("upgrade_batch_items", "script_id", "TEXT");
  addColumnIfMissing("upgrade_batch_items", "script_scope", "TEXT");
  addColumnIfMissing("upgrade_batch_items", "upgrade_state_unknown", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("upgrade_batch_items", "system_name", "TEXT");
  // Group scripts can also run on each of the group's systems in the batch.
  addColumnIfMissing("dashboard_groups", "pre_upgrade_all_systems", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("dashboard_groups", "post_upgrade_all_systems", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("upgrade_batch_items", "all_systems", "INTEGER NOT NULL DEFAULT 0");
  // Single updates can be left out of a system's upgrade in a batch.
  addColumnIfMissing("upgrade_batch_items", "excluded_packages", "TEXT");
  // A system's upgrade in a batch can be limited to one package manager.
  addColumnIfMissing("upgrade_batch_items", "only_pkg_manager", "TEXT");
  // Update schedules can limit it to several.
  addColumnIfMissing("upgrade_batch_items", "only_pkg_managers", "TEXT");
  // It keeps to the package managers it was queued for.
  addColumnIfMissing("upgrade_batch_items", "queued_pkg_managers", "TEXT");
  // An upgrade that a restart interrupted keeps the failures and warnings from before it.
  addColumnIfMissing("upgrade_batch_items", "upgrade_progress", "TEXT");
  addColumnIfMissing("upgrade_batch_items", "remote_route", "TEXT");
  // A batch can run a full upgrade instead of the normal one.
  addColumnIfMissing("upgrade_batches", "operation", "TEXT NOT NULL DEFAULT 'upgrade_all'");
  // Groups can be marked with a color on the dashboard.
  addColumnIfMissing("dashboard_groups", "color", "TEXT");

  // Services that still run replaced binaries or libraries, and the per-system skip list.
  addColumnIfMissing("systems", "service_restart_info", "TEXT");
  addColumnIfMissing("systems", "service_restart_count", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("systems", "service_restart_skip_patterns", "TEXT");
  // The scan runs a sudo command on every refresh, so systems opt in one by one.
  addColumnIfMissing("systems", "service_restart_enabled", "INTEGER NOT NULL DEFAULT 0");
  // needrestart runs as root on every refresh, and releases without current
  // vendor security updates allow local privilege escalation, so it is opt-in.
  addColumnIfMissing("systems", "service_restart_needrestart", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("systems", "service_restart_banner_dismissed", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("systems", "service_restart_warning_dismissed", "TEXT");
  // Read-only systems are only checked: nothing that changes the host runs on them.
  addColumnIfMissing("systems", "read_only", "INTEGER NOT NULL DEFAULT 0");
  // Set when a detection script changed or a release added a built-in package manager,
  // so the next check detects package managers again.
  addColumnIfMissing("systems", "pkg_managers_detection_stale", "INTEGER NOT NULL DEFAULT 0");

  addColumnIfMissing("systems", "pkg_managers_detection_version", "TEXT");
  // Tells a running operation that a package manager was turned off, even if it is on again.
  addColumnIfMissing("systems", "pkg_manager_turn_offs", "TEXT");
  // Set when the SSH target changed after the managers were found. A detection already
  // pending when this column arrives may be due to such a change.
  if (addColumnIfMissing("systems", "pkg_managers_from_old_target", "INTEGER NOT NULL DEFAULT 0")) {
    _db.run(sql`UPDATE systems SET pkg_managers_from_old_target = 1 WHERE pkg_managers_detection_stale = 1`);
  }
  // When each package manager was last checked, as Refresh schedules can be limited to some.
  // Until now every check covered all of them.
  if (addColumnIfMissing("systems", "pkg_manager_checks", "TEXT")) {
    for (const table of ["update_cache", "installed_package_cache"]) {
      _sqlite.exec(`DELETE FROM ${table}
        WHERE system_id IN (SELECT id FROM systems WHERE pkg_managers_from_old_target = 1)`);
    }
    _db.run(sql`UPDATE systems SET pkg_manager_checks = (
        SELECT json_group_object(active.value, json_object('checkedAt', systems.last_seen_at))
        FROM json_each(CASE
          WHEN json_valid(systems.detected_pkg_managers) THEN systems.detected_pkg_managers
          WHEN systems.pkg_manager IS NOT NULL THEN json_array(systems.pkg_manager)
          ELSE '[]'
        END) AS active
        WHERE active.value NOT IN (SELECT value FROM json_each(
          CASE WHEN json_valid(systems.disabled_pkg_managers) THEN systems.disabled_pkg_managers ELSE '[]' END
        ))
      )
      WHERE pkg_managers_from_old_target = 0 AND last_seen_at IS NOT NULL`);
  }

  // Cleanup: if the dashboard restarted mid-operation, SSH-safe maintenance is
  // expected to continue remotely and should show a warning instead of failure.
  _db.run(sql`UPDATE update_history
    SET status = CASE
      WHEN action IN ('upgrade_all', 'full_upgrade_all', 'upgrade_package', 'autoremove', 'pre_upgrade', 'post_upgrade', 'group_pre_upgrade', 'group_post_upgrade', 'custom_action') THEN 'warning'
      ELSE 'failed'
    END,
    completed_at = datetime('now'),
    output = CASE
      WHEN action IN ('upgrade_all', 'full_upgrade_all', 'upgrade_package', 'autoremove', 'pre_upgrade', 'post_upgrade', 'group_pre_upgrade', 'group_post_upgrade', 'custom_action')
        THEN 'Server restarted while operation was in progress'
      ELSE output
    END,
    error = CASE
      WHEN action IN ('upgrade_all', 'full_upgrade_all', 'upgrade_package', 'autoremove', 'pre_upgrade', 'post_upgrade', 'group_pre_upgrade', 'group_post_upgrade', 'custom_action')
        THEN NULL
      ELSE 'Server restarted while operation was in progress'
    END
    WHERE status = 'started'
      AND id NOT IN (
        SELECT history_id
        FROM upgrade_batch_items
        WHERE history_id IS NOT NULL
          AND status IN ('queued', 'running')
      )`);

  // Older failed batches could leave their initial activity row queued.
  // Preserve only entries still owned by a resumable batch.
  _db.run(sql`UPDATE update_history
    SET status = 'failed', completed_at = datetime('now'),
        error = 'Queued operation is no longer active'
    WHERE status = 'queued' AND NOT EXISTS (
      SELECT 1 FROM upgrade_batch_items AS item
      JOIN upgrade_batches AS batch ON batch.id = item.batch_id
      WHERE item.history_id = update_history.id
        AND item.status IN ('queued', 'running')
        AND batch.status IN ('queued', 'running')
    )`);

  // Cleanup: remove obsolete settings
  _db.run(
    sql`DELETE FROM settings WHERE key IN ('check_flatpak', 'check_snap', 'auto_hide_kept_back_updates')`,
  );

  migrateCustomManagerName("deb-get", BUILTIN_DEB_GET_MIGRATION_KEY);
  migrateCustomManagerName("pkg", "builtin_pkg_name_migrated");
  migrateCustomManagerName("docker", "builtin_docker_name_migrated");
  migrateCustomManagerName("podman", "builtin_podman_name_migrated");
  redetectForNewBuiltinManagers();
  migrateCustomPackageManagerConfigKeys();
  migrateLegacyAptAutoHideIntoPackageManagerConfigs();
  migrateHiddenUpdateHideReasons();
  migrateKnownPins();

  // Migration: migrate old settings-based notifications to notifications table
  migrateNotificationSettings(_db);
  migrateLegacyEmailNotificationConfigs(_db);
  migrateLegacyCredentials(_db);
  _db.transaction((tx) => syncSystemCredentialUsernames(tx));
  recountServiceRestarts(_db);

  migrateOidcUnmatchedRole(_db);
  migrateOidcEndSessionDefault(_db);

  // Seed default settings
  for (const s of DEFAULT_SETTINGS) {
    _db.run(
      sql`INSERT OR IGNORE INTO settings (key, value, description) VALUES (${s.key}, ${s.value}, ${s.description})`,
    );
  }

  migrateRefreshScheduleSettings(_db);
  migrateNotificationSchedules(_db);

  // Cleanup: remove obsolete notification settings
  _db.run(sql`DELETE FROM settings WHERE key IN (
    'notifications_enabled', 'notification_methods', 'notify_on_updates', 'notify_on_unreachable',
    'smtp_host', 'smtp_port', 'smtp_secure', 'smtp_user', 'smtp_password', 'smtp_from', 'notification_email_to',
    'ntfy_url', 'ntfy_topic', 'ntfy_token', 'ntfy_priority'
  )`);

  migrateNotificationUpdateDedupeState(_db);

  return _db;
}

/**
 * Counts the stored service-restart scans again on every start. What counts can
 * change with a release, and a restored backup may come from an older one; the
 * system page counts for itself, so an old number would contradict it.
 */
function recountServiceRestarts(db: BetterSQLite3Database<typeof schema>): void {
  const rows = db.select({
    id: schema.systems.id,
    info: schema.systems.serviceRestartInfo,
    skipPatterns: schema.systems.serviceRestartSkipPatterns,
    count: schema.systems.serviceRestartCount,
  }).from(schema.systems).all();
  for (const row of rows) {
    const info = parseServiceRestartInfo(row.info);
    if (!info) continue;
    const count = countServicesNeedingRestart(
      info,
      resolveServiceSkipPatterns(parseServiceRestartSkipPatterns(row.skipPatterns)),
    );
    if (count === row.count) continue;
    db.update(schema.systems).set({ serviceRestartCount: count }).where(eq(schema.systems.id, row.id)).run();
  }
}

/**
 * OIDC users used to receive full access unconditionally. Keep that behavior
 * for installs that already use OIDC; new installs default to denying users
 * that match no configured group.
 */
function migrateOidcUnmatchedRole(
  db: BetterSQLite3Database<typeof schema>,
): void {
  const existing = db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, "oidc_unmatched_role"))
    .get();
  if (existing) return;
  if (!isOidcInUse(db)) return;

  db.run(
    sql`INSERT OR IGNORE INTO settings (key, value, description) VALUES ('oidc_unmatched_role', 'admin', 'Access for OIDC users that match no configured group: deny, admin, or read-only')`,
  );
}

function isOidcInUse(db: BetterSQLite3Database<typeof schema>): boolean {
  const issuer = db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, "oidc_issuer"))
    .get();
  const oidcUser = db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.authProvider, "oidc"))
    .get();
  return !!issuer?.value || !!oidcUser;
}

/**
 * Ending the provider session on logout used to default to on and now defaults
 * to off. Installs that already use OIDC, from the database or the environment,
 * keep it on; others get the new default.
 */
function migrateOidcEndSessionDefault(
  db: BetterSQLite3Database<typeof schema>,
): void {
  const marker = db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, OIDC_END_SESSION_DEFAULT_MIGRATION_KEY))
    .get();
  if (marker) return;

  if (isOidcInUse(db)) {
    db.run(
      sql`INSERT OR IGNORE INTO settings (key, value, description) VALUES ('oidc_end_session', 'true', 'Also sign out of the OIDC provider when an SSO user logs out (RP-initiated logout)')`,
    );
  } else if (!process.env[OIDC_ISSUER_ENV_VAR]?.trim()) {
    db.run(
      sql`UPDATE settings SET value = 'false' WHERE key = 'oidc_end_session'`,
    );
  }
  // With OIDC configured from the environment, an upgraded install keeps its
  // saved value; a new install has none yet and is seeded with the new default.
  db.insert(schema.settings)
    .values({
      key: OIDC_END_SESSION_DEFAULT_MIGRATION_KEY,
      value: "true",
      description: "The OIDC end-session default was migrated to off",
    })
    .onConflictDoNothing()
    .run();
}

function normalizeLegacyInteger(
  value: string | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  const parsed = Number.parseInt(value || "", 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function legacyIntervalMinutesToCron(intervalMinutes: number): string {
  if (intervalMinutes <= 59) return `*/${intervalMinutes} * * * *`;
  if (intervalMinutes === 1440) return "0 0 * * *";
  if (intervalMinutes % 60 === 0) {
    const hours = Math.min(23, Math.max(1, intervalMinutes / 60));
    return `0 */${hours} * * *`;
  }

  const roundedHours = Math.min(
    23,
    Math.max(1, Math.round(intervalMinutes / 60)),
  );
  return `0 */${roundedHours} * * *`;
}

function truncateScheduleName(value: string): string {
  if (value.length <= MAX_SCHEDULE_NAME_LENGTH) return value;
  return `${value.slice(0, MAX_SCHEDULE_NAME_LENGTH - 3).trimEnd()}...`;
}

function generateMigratedNotificationScheduleName(cron: string): string {
  try {
    const description = cronstrue.toString(cron, {
      verbose: true,
      use24HourTimeFormat: true,
    });
    return truncateScheduleName(`Notification - ${description}`);
  } catch {
    return truncateScheduleName(`Notification schedule ${cron}`);
  }
}

function migrateRefreshScheduleSettings(
  db: BetterSQLite3Database<typeof schema>,
): void {
  const marker = db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, SCHEDULE_REFRESH_MIGRATION_KEY))
    .get();
  if (marker) return;

  const rows = db
    .select({ key: schema.settings.key, value: schema.settings.value })
    .from(schema.settings)
    .where(
      sql`${schema.settings.key} IN ('check_interval_minutes', 'cache_duration_hours')`,
    )
    .all();
  const legacySettings = Object.fromEntries(
    rows.map((row) => [row.key, row.value]),
  );
  const intervalMinutes = normalizeLegacyInteger(
    legacySettings.check_interval_minutes,
    5,
    1440,
    15,
  );
  const cacheDurationHours = normalizeLegacyInteger(
    legacySettings.cache_duration_hours,
    0,
    168,
    12,
  );
  const existingCount =
    (
      db.all(sql`SELECT COUNT(*) as count FROM schedules`)[0] as
        { count?: number } | undefined
    )?.count ?? 0;

  if (existingCount === 0) {
    db.insert(schema.schedules)
      .values({
        sortOrder: 0,
        name: "Default refresh",
        type: "refresh",
        enabled: 1,
        systemIds: null,
        config: JSON.stringify({
          cron: legacyIntervalMinutesToCron(intervalMinutes),
          cacheDurationHours,
        }),
      })
      .run();
  }

  db.insert(schema.settings)
    .values({
      key: SCHEDULE_REFRESH_MIGRATION_KEY,
      value: "true",
      description: "Refresh settings were migrated to the schedules table",
    })
    .run();
}

function parseScheduleConfigJson(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function migrateNotificationSchedules(
  db: BetterSQLite3Database<typeof schema>,
): void {
  const marker = db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, NOTIFICATION_SCHEDULE_MIGRATION_KEY))
    .get();

  const legacyChannels = db
    .select({
      id: schema.notifications.id,
      schedule: schema.notifications.schedule,
    })
    .from(schema.notifications)
    .all()
    .filter((row) => row.schedule && row.schedule !== "immediate");

  db.update(schema.notifications)
    .set({ schedule: null })
    .where(eq(schema.notifications.schedule, "immediate"))
    .run();

  if (marker && legacyChannels.length === 0) return;

  const existingNotificationSchedules = db
    .select()
    .from(schema.schedules)
    .all()
    .filter((row) => row.type === "notification_digest");

  const schedulesByCron = new Map<
    string,
    {
      id: number;
      cron: string;
      notificationIds: Set<number>;
    }
  >();
  for (const schedule of existingNotificationSchedules) {
    const config = parseScheduleConfigJson(schedule.config);
    const cron = typeof config.cron === "string" ? config.cron.trim() : "";
    if (!cron || schedulesByCron.has(cron)) continue;
    const ids = Array.isArray(config.notificationIds)
      ? config.notificationIds
          .map(Number)
          .filter((id) => Number.isInteger(id) && id > 0)
      : [];
    schedulesByCron.set(cron, {
      id: schedule.id,
      cron,
      notificationIds: new Set(ids),
    });
  }

  let nextSortOrder =
    (
      db.all(
        sql`SELECT COALESCE(MAX(sort_order), -1) as value FROM schedules`,
      )[0] as { value?: number } | undefined
    )?.value ?? -1;

  for (const channel of legacyChannels) {
    const cron = channel.schedule?.trim();
    if (!cron) continue;

    let target = schedulesByCron.get(cron);
    if (!target) {
      nextSortOrder += 1;
      const inserted = db
        .insert(schema.schedules)
        .values({
          sortOrder: nextSortOrder,
          name: generateMigratedNotificationScheduleName(cron),
          type: "notification_digest",
          enabled: 1,
          systemIds: null,
          config: JSON.stringify({ cron, notificationIds: [channel.id] }),
        })
        .returning({ id: schema.schedules.id })
        .get();
      target = {
        id: inserted.id,
        cron,
        notificationIds: new Set([channel.id]),
      };
      schedulesByCron.set(cron, target);
    } else if (!target.notificationIds.has(channel.id)) {
      target.notificationIds.add(channel.id);
      db.update(schema.schedules)
        .set({
          config: JSON.stringify({
            cron: target.cron,
            notificationIds: Array.from(target.notificationIds),
          }),
        })
        .where(eq(schema.schedules.id, target.id))
        .run();
    }

    db.update(schema.notifications)
      .set({ schedule: null })
      .where(eq(schema.notifications.id, channel.id))
      .run();
  }

  db.run(sql`
    INSERT OR IGNORE INTO settings (key, value, description)
    VALUES (
      ${NOTIFICATION_SCHEDULE_MIGRATION_KEY},
      'true',
      'Notification schedules were migrated to the schedules table'
    )
  `);
}

function migrateLegacyAptAutoHideIntoPackageManagerConfigs(): void {
  if (!_db) return;

  const rows = _db
    .select({
      id: schema.systems.id,
      autoHideKeptBackUpdates: schema.systems.autoHideKeptBackUpdates,
      pkgManagerConfigs: schema.systems.pkgManagerConfigs,
    })
    .from(schema.systems)
    .where(eq(schema.systems.autoHideKeptBackUpdates, 1))
    .all();

  for (const row of rows) {
    // Everything else is kept as it is stored: the definitions that tell which custom
    // entries a manager has are not at hand here.
    let configs: Record<string, unknown> = {};
    try {
      const stored: unknown = JSON.parse(row.pkgManagerConfigs ?? "{}");
      if (stored && typeof stored === "object" && !Array.isArray(stored)) configs = stored as Record<string, unknown>;
    } catch {
      // Unreadable settings are not in use either.
    }
    const apt = configs.apt && typeof configs.apt === "object" && !Array.isArray(configs.apt)
      ? configs.apt as Record<string, unknown>
      : {};
    if (typeof apt.autoHideKeptBackUpdates === "boolean") continue;
    _db
      .update(schema.systems)
      .set({ pkgManagerConfigs: JSON.stringify({ ...configs, apt: { ...apt, autoHideKeptBackUpdates: true } }) })
      .where(eq(schema.systems.id, row.id))
      .run();
  }
}

// Before normalizing config, move a custom manager out of a newly built-in
// name once. Later rows with this name store legitimate built-in settings.
function migrateCustomManagerName(from: string, migrationKey: string): void {
  if (!_sqlite) return;
  const sqlite = _sqlite;
  const alreadyMigrated = sqlite
    .prepare("SELECT 1 FROM settings WHERE key = ?")
    .get(migrationKey);
  if (alreadyMigrated) return;

  const existing = sqlite
    .prepare("SELECT id FROM custom_package_managers WHERE name = ?")
    .get(from);
  const markMigrated = sqlite.prepare(
    "INSERT OR IGNORE INTO settings (key, value, description) VALUES (?, '1', ?)",
  );
  if (!existing) {
    markMigrated.run(migrationKey, `${from} custom manager rename check completed`);
    return;
  }

  let to = `${from}-custom`;
  for (let suffix = 2; sqlite.prepare("SELECT 1 FROM custom_package_managers WHERE name = ?").get(to); suffix++) {
    to = `${from}-custom-${suffix}`;
  }

  const renameInJsonArray = (value: string | null): string | null => {
    if (!value) return value;
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed)
        ? JSON.stringify(parsed.map((entry) => (entry === from ? to : entry)))
        : value;
    } catch {
      return value;
    }
  };
  const renameObjectKey = (value: string | null): string | null => {
    if (!value) return value;
    try {
      const parsed = JSON.parse(value);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !(from in parsed)) return value;
      const { [from]: moved, ...rest } = parsed as Record<string, unknown>;
      return JSON.stringify({ ...rest, [to]: moved });
    } catch {
      return value;
    }
  };

  sqlite.transaction(() => {
    sqlite.prepare("UPDATE custom_package_managers SET name = ? WHERE name = ?").run(to, from);
    sqlite.prepare("UPDATE custom_scripts SET pkg_manager = ? WHERE pkg_manager = ?").run(to, from);
    sqlite
      .prepare("UPDATE system_script_overrides SET operation_key = ? || substr(operation_key, ?) WHERE operation_key LIKE ?")
      .run(`${to}/`, from.length + 2, `${from}/%`);
    for (const table of [
      "update_cache",
      "installed_package_cache",
      "hidden_updates",
      "known_pins",
      "package_manager_issues",
      "notification_delivered_updates",
    ]) {
      sqlite.prepare(`UPDATE ${table} SET pkg_manager = ? WHERE pkg_manager = ?`).run(to, from);
    }
    const rows = sqlite
      .prepare("SELECT id, pkg_manager, detected_pkg_managers, disabled_pkg_managers, pkg_manager_configs, pkg_manager_secret_refs FROM systems")
      .all() as Array<{
        id: number;
        pkg_manager: string | null;
        detected_pkg_managers: string | null;
        disabled_pkg_managers: string | null;
        pkg_manager_configs: string | null;
        pkg_manager_secret_refs: string | null;
      }>;
    const updateSystem = sqlite.prepare(`UPDATE systems SET
      pkg_manager = ?, detected_pkg_managers = ?, disabled_pkg_managers = ?,
      pkg_manager_configs = ?, pkg_manager_secret_refs = ?
      WHERE id = ?`);
    for (const row of rows) {
      updateSystem.run(
        row.pkg_manager === from ? to : row.pkg_manager,
        renameInJsonArray(row.detected_pkg_managers),
        renameInJsonArray(row.disabled_pkg_managers),
        renameObjectKey(row.pkg_manager_configs),
        renameObjectKey(row.pkg_manager_secret_refs),
        row.id,
      );
    }
    markMigrated.run(migrationKey, `Renamed custom ${from} package manager to ${to}`);
  })();
}

// Systems with known package managers are not detected again on their own, so they would
// never get a manager that a new release supports. Runs on every start and compares with
// the built-in managers of the last one; databases from before this list have none.
function redetectForNewBuiltinManagers(): void {
  if (!_sqlite) return;
  const sqlite = _sqlite;
  const stored = sqlite
    .prepare("SELECT value FROM settings WHERE key = ?")
    .get(KNOWN_BUILTIN_MANAGERS_KEY) as { value: string } | undefined;
  const current = JSON.stringify(BUILTIN_PACKAGE_MANAGERS);
  if (stored?.value === current) return;

  let known: unknown = null;
  try {
    known = JSON.parse(stored?.value ?? "null");
  } catch {
    // An unreadable list counts as none.
  }
  const hasNew = BUILTIN_PACKAGE_MANAGERS.some((name) => !Array.isArray(known) || !known.includes(name));

  sqlite.transaction(() => {
    if (hasNew) {
      sqlite.exec(`UPDATE systems SET
        pkg_managers_detection_stale = 1,
        pkg_managers_detection_version = lower(hex(randomblob(16)))`);
    }
    sqlite
      .prepare(`INSERT INTO settings (key, value, description) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(KNOWN_BUILTIN_MANAGERS_KEY, current, "Built-in package managers that systems were checked for");
  })();
}

// Seeds known pins from existing rows, so a pin lookup that fails on the first check
// after upgrading does not release them. Limited to managers that report failed lookups.
function migrateKnownPins(): void {
  if (!_sqlite) return;
  const sqlite = _sqlite;
  const alreadyMigrated = sqlite
    .prepare("SELECT 1 FROM settings WHERE key = ?")
    .get(KNOWN_PINS_MIGRATION_KEY);
  if (alreadyMigrated) return;

  sqlite.transaction(() => {
    sqlite.exec(`
      INSERT OR IGNORE INTO known_pins (system_id, pkg_manager, package_name)
      SELECT system_id, pkg_manager, package_name FROM update_cache
      WHERE is_kept_back = 1 AND pkg_manager IN ('apk', 'flatpak', 'snap', 'deb-get')
      UNION
      SELECT system_id, pkg_manager, package_name FROM hidden_updates
      WHERE active = 1 AND (is_kept_back = 1 OR hide_reason = 'kept_back')
        AND pkg_manager IN ('apk', 'flatpak', 'snap', 'deb-get')
    `);
    sqlite
      .prepare("INSERT OR IGNORE INTO settings (key, value, description) VALUES (?, '1', ?)")
      .run(KNOWN_PINS_MIGRATION_KEY, "Known pins were seeded from cached and hidden updates");
  })();
}

function migrateHiddenUpdateHideReasons(): void {
  if (!_db) return;

  const alreadyMigrated = _db
    .select({ key: schema.settings.key })
    .from(schema.settings)
    .where(eq(schema.settings.key, HIDDEN_UPDATE_HIDE_REASON_MIGRATION_KEY))
    .get();
  if (alreadyMigrated) return;

  const systemRows = _db
    .select({
      id: schema.systems.id,
      autoHideKeptBackUpdates: schema.systems.autoHideKeptBackUpdates,
      pkgManagerConfigs: schema.systems.pkgManagerConfigs,
    })
    .from(schema.systems)
    .all();

  for (const row of systemRows) {
    const configuredValue = getAptAutoHideKeptBackUpdates(
      parsePackageManagerConfigs(row.pkgManagerConfigs),
    );
    const autoHideEnabled =
      configuredValue ?? (row.autoHideKeptBackUpdates === 1);
    if (!autoHideEnabled) continue;

    _db
      .update(schema.hiddenUpdates)
      .set({ hideReason: "kept_back" })
      .where(
        and(
          eq(schema.hiddenUpdates.systemId, row.id),
          eq(schema.hiddenUpdates.pkgManager, "apt"),
        ),
      )
      .run();
  }

  _db
    .insert(schema.settings)
    .values({
      key: HIDDEN_UPDATE_HIDE_REASON_MIGRATION_KEY,
      value: "true",
      description:
        "Existing APT hidden updates were classified by their auto-hide setting",
    })
    .onConflictDoNothing()
    .run();
}

function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    const parsed = JSON.parse(value) as T;
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function migrateCustomPackageManagerConfigKeys(): void {
  if (!_db) return;

  const managerRows = _db
    .select({
      id: schema.customPackageManagers.id,
      name: schema.customPackageManagers.name,
      configEntries: schema.customPackageManagers.configEntries,
    })
    .from(schema.customPackageManagers)
    .all();

  const definitions: CustomPackageManagerConfigDefinition[] = [];
  for (const row of managerRows) {
    const configEntries = normalizeCustomPackageManagerConfigEntriesForManager(
      row.name,
      parseJson<unknown>(row.configEntries, []),
    );
    definitions.push({ name: row.name, configEntries });
    const serialized = configEntries.length
      ? JSON.stringify(configEntries)
      : null;
    if (serialized === row.configEntries) continue;
    _db
      .update(schema.customPackageManagers)
      .set({ configEntries: serialized })
      .where(eq(schema.customPackageManagers.id, row.id))
      .run();
  }

  const systemsRows = _db
    .select({
      id: schema.systems.id,
      pkgManagerConfigs: schema.systems.pkgManagerConfigs,
    })
    .from(schema.systems)
    .all();

  for (const row of systemsRows) {
    const normalized = parsePackageManagerConfigs(
      row.pkgManagerConfigs,
      definitions,
    );
    const serialized = serializePackageManagerConfigs(normalized, definitions);
    if (serialized === row.pkgManagerConfigs) continue;
    _db
      .update(schema.systems)
      .set({ pkgManagerConfigs: serialized })
      .where(eq(schema.systems.id, row.id))
      .run();
  }
}

function migrateSystemsTableShape(
  hasIgnoreKeptBackPackages: boolean,
  hasAutoHideKeptBackUpdates: boolean,
): void {
  if (!_sqlite) return;

  const tableDefinition = _sqlite
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'systems'",
    )
    .get() as { sql?: string } | null;
  const hasLegacyConstraint =
    typeof tableDefinition?.sql === "string" &&
    /UNIQUE\s*\(\s*hostname\s*,\s*port\s*,\s*username\s*\)/i.test(
      tableDefinition.sql,
    );

  if (hasLegacyConstraint || hasIgnoreKeptBackPackages) {
    rebuildSystemsTable(_sqlite, {
      hasIgnoreKeptBackPackages,
      hasAutoHideKeptBackUpdates,
    });
  }

  _sqlite.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS ${SYSTEMS_CONNECTION_UNIQUE_INDEX}
     ON systems (hostname, port, username, COALESCE(proxy_jump_system_id, 0))`,
  );
}

/**
 * Adds a column that databases from older versions lack. Unlike an ALTER TABLE in
 * a try/catch, any other failure (a typo, a missing table) still stops startup.
 * Returns whether the column was added, for migrations that fill it in.
 */
function addColumnIfMissing(table: string, column: string, definition: string): boolean {
  if (!_sqlite) throw new Error("Database not initialized");
  if (sqliteHasColumn(_sqlite, table, column)) return false;
  _sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  return true;
}

function sqliteHasTable(sqlite: SqliteClient, tableName: string): boolean {
  const row = sqlite
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { present?: number } | undefined;
  return row?.present === 1;
}

function sqliteHasColumn(sqlite: SqliteClient, tableName: string, columnName: string): boolean {
  return (sqlite
    .prepare(`PRAGMA table_info(${tableName})`)
    .all() as Array<{ name?: string }>)
    .some((column) => column.name === columnName);
}

function migrateLegacyUpgradeGroups(
  hadLegacyUpgradeGroups: boolean,
  hasIgnoreKeptBackPackages: boolean,
  hasAutoHideKeptBackUpdates: boolean,
): void {
  if (!_sqlite || !hadLegacyUpgradeGroups) return;
  const sqlite = _sqlite;
  const hasLegacyGroupColumn = sqliteHasColumn(sqlite, "systems", "upgrade_group_id");
  const hasLegacyOrderColumn = sqliteHasColumn(sqlite, "systems", "upgrade_order");
  const oldUngroupedSortOrder = sqlite
    .prepare("SELECT value FROM settings WHERE key = 'upgrade_ungrouped_sort_order'")
    .get() as { value?: string } | undefined;

  sqlite.exec("PRAGMA foreign_keys=OFF");
  try {
    sqlite.exec("BEGIN");
    // Legacy Upgrade All grouping is authoritative if both models exist.
    sqlite.exec("DROP TABLE dashboard_groups");
    sqlite.exec("ALTER TABLE upgrade_groups RENAME TO dashboard_groups");

    if (hasLegacyGroupColumn || hasLegacyOrderColumn) {
      sqlite.exec(`
        UPDATE systems
        SET dashboard_group_id = CASE
          WHEN ${hasLegacyGroupColumn ? "upgrade_group_id" : "NULL"} IN (SELECT id FROM dashboard_groups) THEN ${hasLegacyGroupColumn ? "upgrade_group_id" : "NULL"}
          ELSE NULL
        END,
        dashboard_order = CASE
          WHEN ${hasLegacyOrderColumn ? "upgrade_order" : "NULL"} IS NULL OR ${hasLegacyOrderColumn ? "upgrade_order" : "0"} <= 0 THEN 1
          ELSE ${hasLegacyOrderColumn ? "upgrade_order" : "1"}
        END
      `);
    }

    // Rebuild even when a legacy table has no placement rows so obsolete
    // upgrade columns are removed from the canonical systems table.
    rebuildSystemsTableWithinTransaction(sqlite, {
      hasIgnoreKeptBackPackages,
      hasAutoHideKeptBackUpdates,
    });

    if (sqliteHasTable(sqlite, "upgrade_batch_items")) {
      sqlite.exec(`
        UPDATE upgrade_batch_items
        SET group_id = NULL
        WHERE group_id IS NOT NULL
          AND group_id NOT IN (SELECT id FROM dashboard_groups)
      `);
    }
    rebuildUpgradeBatchItemsWithinTransaction(sqlite);

    if (oldUngroupedSortOrder?.value !== undefined) {
      sqlite
        .prepare(`
          INSERT INTO settings (key, value, description)
          VALUES ('dashboard_ungrouped_sort_order', ?, 'Sort position of the implicit Ungrouped dashboard group')
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, description = excluded.description, updated_at = datetime('now')
        `)
        .run(oldUngroupedSortOrder.value);
    }
    sqlite.exec("DELETE FROM settings WHERE key = 'upgrade_ungrouped_sort_order'");
    sqlite.exec("COMMIT");
  } catch (error) {
    try {
      sqlite.exec("ROLLBACK");
    } catch {
      // Preserve the original migration error.
    }
    throw error;
  } finally {
    sqlite.exec("PRAGMA foreign_keys=ON");
  }
}

function rebuildSystemsTable(
  sqlite: SqliteClient,
  opts: {
    hasIgnoreKeptBackPackages: boolean;
    hasAutoHideKeptBackUpdates: boolean;
  },
): void {
  sqlite.exec("PRAGMA foreign_keys=OFF");
  try {
    sqlite.exec("BEGIN");
    rebuildSystemsTableWithinTransaction(sqlite, opts);
    sqlite.exec("COMMIT");
  } catch (error) {
    try {
      sqlite.exec("ROLLBACK");
    } catch {}
    throw error;
  } finally {
    sqlite.exec("PRAGMA foreign_keys=ON");
  }
}

function rebuildSystemsTableWithinTransaction(
  sqlite: SqliteClient,
  opts: {
    hasIgnoreKeptBackPackages: boolean;
    hasAutoHideKeptBackUpdates: boolean;
  },
): void {
  const systemsTableSql = `
    CREATE TABLE systems__new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      name TEXT NOT NULL,
      hostname TEXT NOT NULL,
      port INTEGER NOT NULL DEFAULT 22,
      credential_id INTEGER REFERENCES credentials(id) ON DELETE RESTRICT,
      proxy_jump_system_id INTEGER REFERENCES systems(id) ON DELETE RESTRICT,
      auth_type TEXT NOT NULL DEFAULT 'password',
      username TEXT NOT NULL,
      encrypted_password TEXT,
      encrypted_private_key TEXT,
      encrypted_key_passphrase TEXT,
      encrypted_sudo_password TEXT,
      host_key_verification_enabled INTEGER NOT NULL DEFAULT 1,
      trusted_host_key TEXT,
      trusted_host_key_algorithm TEXT,
      trusted_host_key_fingerprint_sha256 TEXT,
      host_key_trusted_at TEXT,
      pkg_manager TEXT,
      detected_pkg_managers TEXT,
      disabled_pkg_managers TEXT,
      pkg_manager_configs TEXT,
      pkg_manager_secret_refs TEXT,
      auto_hide_kept_back_updates INTEGER NOT NULL DEFAULT 0,
      os_id TEXT,
      os_id_like TEXT,
      os_name TEXT,
      os_version TEXT,
      os_version_codename TEXT,
      kernel TEXT,
      hostname_remote TEXT,
      uptime TEXT,
      uptime_seconds REAL,
      arch TEXT,
      cpu_cores TEXT,
      memory TEXT,
      disk TEXT,
      exclude_from_upgrade_all INTEGER NOT NULL DEFAULT 0,
      dashboard_group_id INTEGER REFERENCES dashboard_groups(id) ON DELETE SET NULL,
      dashboard_order INTEGER NOT NULL DEFAULT 0,
      update_priority INTEGER NOT NULL DEFAULT 1,
      hidden INTEGER NOT NULL DEFAULT 0,
      needs_reboot INTEGER NOT NULL DEFAULT 0,
      boot_id TEXT,
      reboot_dismissed_boot_id TEXT,
      reboot_dismissed_uptime_seconds REAL,
      reboot_dismissed_at TEXT,
      os_lifecycle_dismissed_key TEXT,
      os_lifecycle_dismissed_at TEXT,
      root_user_banner_dismissed INTEGER NOT NULL DEFAULT 0,
      root_user_banner_dismissed_host_key_fingerprint_sha256 TEXT,
      repository_source_editing_enabled INTEGER NOT NULL DEFAULT 0,
      system_info_updated_at TEXT,
      is_reachable INTEGER NOT NULL DEFAULT 0,
      last_seen_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_notified_hash TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `;
  const insertColumns = [
    "id",
    "sort_order",
    "name",
    "hostname",
    "port",
    "credential_id",
    "proxy_jump_system_id",
    "auth_type",
    "username",
    "encrypted_password",
    "encrypted_private_key",
    "encrypted_key_passphrase",
    "encrypted_sudo_password",
    "host_key_verification_enabled",
    "trusted_host_key",
    "trusted_host_key_algorithm",
    "trusted_host_key_fingerprint_sha256",
    "host_key_trusted_at",
    "pkg_manager",
    "detected_pkg_managers",
    "disabled_pkg_managers",
    "pkg_manager_configs",
    "pkg_manager_secret_refs",
    "auto_hide_kept_back_updates",
    "os_id",
    "os_id_like",
    "os_name",
    "os_version",
    "os_version_codename",
    "kernel",
    "hostname_remote",
    "uptime",
    "uptime_seconds",
    "arch",
    "cpu_cores",
    "memory",
    "disk",
    "exclude_from_upgrade_all",
    "dashboard_group_id",
    "dashboard_order",
    "update_priority",
    "hidden",
    "needs_reboot",
    "boot_id",
    "reboot_dismissed_boot_id",
    "reboot_dismissed_uptime_seconds",
    "reboot_dismissed_at",
    "os_lifecycle_dismissed_key",
    "os_lifecycle_dismissed_at",
    "root_user_banner_dismissed",
    "root_user_banner_dismissed_host_key_fingerprint_sha256",
    "repository_source_editing_enabled",
    "system_info_updated_at",
    "is_reachable",
    "last_seen_at",
    "created_at",
    "last_notified_hash",
    "updated_at",
  ];
  const selectColumns = [
    "id",
    "sort_order",
    "name",
    "hostname",
    "port",
    "credential_id",
    "proxy_jump_system_id",
    "auth_type",
    "username",
    "encrypted_password",
    "encrypted_private_key",
    "encrypted_key_passphrase",
    "encrypted_sudo_password",
    "host_key_verification_enabled",
    "trusted_host_key",
    "trusted_host_key_algorithm",
    "trusted_host_key_fingerprint_sha256",
    "host_key_trusted_at",
    "pkg_manager",
    "detected_pkg_managers",
    "disabled_pkg_managers",
    "pkg_manager_configs",
    "pkg_manager_secret_refs",
    opts.hasAutoHideKeptBackUpdates
      ? "auto_hide_kept_back_updates"
      : opts.hasIgnoreKeptBackPackages
        ? "ignore_kept_back_packages AS auto_hide_kept_back_updates"
        : "0 AS auto_hide_kept_back_updates",
    "os_id",
    "os_id_like",
    "os_name",
    "os_version",
    "os_version_codename",
    "kernel",
    "hostname_remote",
    "uptime",
    "uptime_seconds",
    "arch",
    "cpu_cores",
    "memory",
    "disk",
    "exclude_from_upgrade_all",
    "dashboard_group_id",
    "dashboard_order",
    "update_priority",
    "hidden",
    "needs_reboot",
    "boot_id",
    "reboot_dismissed_boot_id",
    "reboot_dismissed_uptime_seconds",
    "reboot_dismissed_at",
    "os_lifecycle_dismissed_key",
    "os_lifecycle_dismissed_at",
    "root_user_banner_dismissed",
    "root_user_banner_dismissed_host_key_fingerprint_sha256",
    "repository_source_editing_enabled",
    "system_info_updated_at",
    "is_reachable",
    "last_seen_at",
    "created_at",
    "last_notified_hash",
    "updated_at",
  ];

  sqlite.exec(systemsTableSql);
  sqlite.exec(
    `INSERT INTO systems__new (${insertColumns.join(", ")})
     SELECT ${selectColumns.join(", ")} FROM systems`,
  );
  sqlite.exec("DROP TABLE systems");
  sqlite.exec("ALTER TABLE systems__new RENAME TO systems");
}

function rebuildUpgradeBatchItemsWithinTransaction(sqlite: SqliteClient): void {
  if (!sqliteHasTable(sqlite, "upgrade_batch_items")) return;
  sqlite.exec(`
    CREATE TABLE upgrade_batch_items__new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id INTEGER NOT NULL REFERENCES upgrade_batches(id) ON DELETE CASCADE,
      system_id INTEGER NOT NULL REFERENCES systems(id) ON DELETE CASCADE,
      group_id INTEGER REFERENCES dashboard_groups(id) ON DELETE SET NULL,
      group_sort_order INTEGER NOT NULL DEFAULT 0,
      system_sort_order INTEGER NOT NULL DEFAULT 0,
      default_upgrade_mode_override TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      command TEXT,
      pkg_manager TEXT NOT NULL DEFAULT 'system',
      history_id INTEGER REFERENCES update_history(id) ON DELETE SET NULL,
      current_pkg_manager TEXT,
      current_command TEXT,
      remote_pid INTEGER,
      remote_log_file TEXT,
      remote_exit_file TEXT,
      remote_script_file TEXT,
      pre_upgrade_update_count INTEGER,
      error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      started_at TEXT,
      completed_at TEXT
    )
  `);
  const columns = [
    "id", "batch_id", "system_id", "group_id", "group_sort_order", "system_sort_order",
    "default_upgrade_mode_override", "status", "command", "pkg_manager", "history_id",
    "current_pkg_manager", "current_command", "remote_pid", "remote_log_file", "remote_exit_file",
    "remote_script_file", "pre_upgrade_update_count", "error", "created_at", "started_at", "completed_at",
  ];
  sqlite.exec(
    `INSERT INTO upgrade_batch_items__new (${columns.join(", ")})
     SELECT ${columns.join(", ")} FROM upgrade_batch_items`,
  );
  sqlite.exec("DROP TABLE upgrade_batch_items");
  sqlite.exec("ALTER TABLE upgrade_batch_items__new RENAME TO upgrade_batch_items");
}

function migrateNotificationSettings(
  db: BetterSQLite3Database<typeof schema>,
): void {
  // Check if there are already rows in the notifications table
  const existing = db.run(sql`SELECT COUNT(*) as count FROM notifications`);
  // If notifications table already has data, skip migration
  const countRow = db.all(sql`SELECT COUNT(*) as count FROM notifications`);
  if (countRow.length > 0 && (countRow[0] as any).count > 0) return;

  // Read old settings
  const rows = db.all(sql`SELECT key, value FROM settings WHERE key IN (
    'notifications_enabled', 'notification_methods', 'notify_on_updates', 'notify_on_unreachable',
    'smtp_host', 'smtp_port', 'smtp_secure', 'smtp_user', 'smtp_password', 'smtp_from', 'notification_email_to',
    'ntfy_url', 'ntfy_topic', 'ntfy_token', 'ntfy_priority'
  )`);

  if (rows.length === 0) return;

  const s: Record<string, string> = {};
  for (const row of rows) {
    s[(row as any).key] = (row as any).value;
  }

  const enabled = s.notifications_enabled === "true";
  let methods: string[] = [];
  try {
    methods = JSON.parse(s.notification_methods || "[]");
  } catch {
    /* ignore */
  }

  const notifyOn: string[] = [];
  if (s.notify_on_updates !== "false") notifyOn.push("updates");
  if (s.notify_on_unreachable === "true") notifyOn.push("unreachable");
  notifyOn.push("appUpdates");
  const notifyOnJson = JSON.stringify(Array.from(new Set(notifyOn)));

  // Migrate email config if it was configured
  if (methods.includes("email") && s.smtp_host) {
    const smtpTlsMode =
      s.smtp_secure === "false"
        ? "plain"
        : (s.smtp_port || "587") === "465"
          ? "tls"
          : "starttls";
    const config = JSON.stringify({
      smtpHost: s.smtp_host || "",
      smtpPort: s.smtp_port || "587",
      smtpTlsMode,
      allowInsecureTls: "false",
      smtpUser: s.smtp_user || "",
      smtpPassword: s.smtp_password || "",
      smtpFrom: s.smtp_from || "",
      emailTo: s.notification_email_to || "",
    });
    db.run(sql`INSERT INTO notifications (name, type, enabled, notify_on, system_ids, config)
      VALUES ('Email', 'email', ${enabled ? 1 : 0}, ${notifyOnJson}, NULL, ${config})`);
  }

  // Migrate ntfy config if it was configured
  if (methods.includes("ntfy") && s.ntfy_topic) {
    const config = JSON.stringify({
      ntfyUrl: s.ntfy_url || "https://ntfy.sh",
      ntfyTopic: s.ntfy_topic || "",
      ntfyToken: s.ntfy_token || "",
    });
    db.run(sql`INSERT INTO notifications (name, type, enabled, notify_on, system_ids, config)
      VALUES ('ntfy', 'ntfy', ${enabled ? 1 : 0}, ${notifyOnJson}, NULL, ${config})`);
  }
}

function migrateLegacyEmailNotificationConfigs(
  db: BetterSQLite3Database<typeof schema>,
): void {
  const rows = db
    .select({
      id: schema.notifications.id,
      config: schema.notifications.config,
    })
    .from(schema.notifications)
    .where(eq(schema.notifications.type, "email"))
    .all();

  for (const row of rows) {
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(row.config);
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      parsed = { ...value };
    } catch {
      continue;
    }

    let changed = false;
    const smtpPort =
      typeof parsed.smtpPort === "string" && parsed.smtpPort
        ? parsed.smtpPort
        : "587";
    const currentTlsMode = parsed.smtpTlsMode;

    if (
      currentTlsMode !== "plain" &&
      currentTlsMode !== "starttls" &&
      currentTlsMode !== "tls"
    ) {
      const legacySecure = parsed.smtpSecure;
      parsed.smtpTlsMode =
        legacySecure === "false"
          ? "plain"
          : smtpPort === "465"
            ? "tls"
            : "starttls";
      changed = true;
    }

    if ("smtpSecure" in parsed) {
      delete parsed.smtpSecure;
      changed = true;
    }

    if (
      parsed.allowInsecureTls !== "true" &&
      parsed.allowInsecureTls !== "false"
    ) {
      parsed.allowInsecureTls = "false";
      changed = true;
    }

    if (!changed) continue;

    db.update(schema.notifications)
      .set({ config: JSON.stringify(parsed) })
      .where(eq(schema.notifications.id, row.id))
      .run();
  }
}

/**
 * Keep the connection identity index and dashboard in sync with SSH logins.
 * On startup repair older edits where possible. During an edit let a unique
 * constraint failure roll back the whole transaction, including the credential.
 */
export function syncSystemCredentialUsernames(
  db: Pick<BetterSQLite3Database<typeof schema>, "all" | "run">,
  credentialId?: number,
): void {
  const changed = db.all<{ id: number }>(sql`
    UPDATE ${credentialId === undefined ? sql`OR IGNORE` : sql``} systems
    SET username = json_extract(c.payload, '$.username'), updated_at = datetime('now')
    FROM credentials AS c
    WHERE systems.credential_id = c.id
      ${credentialId === undefined ? sql`` : sql`AND c.id = ${credentialId}`}
      AND c.kind IN ('usernamePassword', 'sshKey', 'certificate')
      AND json_valid(c.payload)
      AND json_type(c.payload, '$.username') = 'text'
      AND json_extract(c.payload, '$.username') NOT IN ('', systems.username)
    RETURNING id
  `);
  if (!changed.length) return;

  // As with editing a system directly, scans, needrestart consent, the need for a reboot, the
  // last boot and the packages belong to the old SSH target. A jump login can also change the hosts behind it.
  const affected = db.all<{ id: number }>(sql`
    WITH RECURSIVE affected(id) AS (
      SELECT value FROM json_each(${JSON.stringify(changed.map(({ id }) => id))})
      UNION
      SELECT s.id FROM systems s JOIN affected a ON s.proxy_jump_system_id = a.id
    )
    UPDATE systems SET
      service_restart_info = NULL,
      service_restart_count = 0,
      service_restart_warning_dismissed = NULL,
      service_restart_needrestart = 0,
      needs_reboot = 0,
      boot_id = NULL,
      uptime = NULL,
      uptime_seconds = NULL,
      last_seen_at = NULL,
      pkg_manager_checks = NULL,
      reboot_dismissed_boot_id = NULL,
      reboot_dismissed_uptime_seconds = NULL,
      reboot_dismissed_at = NULL,
      pkg_managers_from_old_target = 1,
      pkg_managers_detection_stale = 1,
      pkg_managers_detection_version = lower(hex(randomblob(16)))
    WHERE id IN (SELECT id FROM affected)
    RETURNING id
  `);
  const affectedIds = JSON.stringify(affected.map(({ id }) => id));
  db.run(sql`DELETE FROM update_cache WHERE system_id IN (SELECT value FROM json_each(${affectedIds}))`);
  db.run(sql`DELETE FROM installed_package_cache WHERE system_id IN (SELECT value FROM json_each(${affectedIds}))`);
}

function migrateLegacyCredentials(
  db: BetterSQLite3Database<typeof schema>,
): void {
  const systemRows = db.select().from(schema.systems).all();
  for (const system of systemRows) {
    if (system.credentialId) continue;

    let kind: "usernamePassword" | "sshKey" | null = null;
    const payload: Record<string, string> = {
      username: system.username,
    };

    if (system.authType === "password" && system.encryptedPassword) {
      kind = "usernamePassword";
      payload.password = normalizeSecretValue(system.encryptedPassword);
    } else if (system.authType === "key" && system.encryptedPrivateKey) {
      kind = "sshKey";
      payload.privateKey = normalizeSecretValue(system.encryptedPrivateKey);
      if (system.encryptedKeyPassphrase) {
        payload.passphrase = normalizeSecretValue(
          system.encryptedKeyPassphrase,
        );
      }
    }

    if (!kind) continue;

    const result = db
      .insert(schema.credentials)
      .values({
        name: `Migrated SSH credential: ${system.name}`,
        kind,
        payload: JSON.stringify(payload),
      })
      .returning({ id: schema.credentials.id })
      .get();

    db.update(schema.systems)
      .set({
        credentialId: result.id,
        encryptedPassword: null,
        encryptedPrivateKey: null,
        encryptedKeyPassphrase: null,
      })
      .where(eq(schema.systems.id, system.id))
      .run();
  }
}

function normalizeSecretValue(value: string): string {
  if (!value) return "";
  let encryptor;
  try {
    encryptor = getEncryptor();
  } catch {
    return value;
  }
  try {
    // Runs before the auth tag migration, so a value with a legacy short tag is
    // already encrypted and must not be encrypted a second time.
    encryptor.decryptWithMetadata(value);
    return value;
  } catch {
    return encryptor.encrypt(value);
  }
}

function migrateCredentialsTable(): void {
  if (!_sqlite) return;

  const columns = _sqlite
    .prepare("PRAGMA table_info(credentials)")
    .all() as Array<{ name?: string }>;

  if (!columns.some((column) => column.name === "usage_scopes")) return;

  _sqlite.exec("PRAGMA foreign_keys=OFF");
  _sqlite.exec(`
    CREATE TABLE credentials_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  _sqlite.exec(`
    INSERT INTO credentials_new (id, sort_order, name, kind, payload, created_at, updated_at)
    SELECT id, 0, name, kind, payload, created_at, updated_at
    FROM credentials
  `);
  _sqlite.exec("DROP TABLE credentials");
  _sqlite.exec("ALTER TABLE credentials_new RENAME TO credentials");
  _sqlite.exec("PRAGMA foreign_keys=ON");
}

const NOTIFICATION_UPDATE_DEDUPE_MIGRATION_KEY =
  "notification_update_dedupe_migrated";

interface DeliveredUpdateSeed {
  systemId: number;
  pkgManager: string;
  packageName: string;
  newVersion: string;
}

function parseNotifyOnForMigration(raw: string | null): string[] {
  if (!raw) return ["updates", "appUpdates"];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.map(String)
      : ["updates", "appUpdates"];
  } catch {
    return ["updates", "appUpdates"];
  }
}

function parseSystemIdsForMigration(raw: string | null): number[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed.map((value) => Number(value)).filter(Number.isInteger);
  } catch {
    return null;
  }
}

function deliveredUpdateSeedKey(
  update: Pick<
    DeliveredUpdateSeed,
    "systemId" | "pkgManager" | "packageName" | "newVersion"
  >,
): string {
  return `${update.systemId}\u0000${update.pkgManager}\u0000${update.packageName}\u0000${update.newVersion}`;
}

function buildVisibleDeliveredUpdatesBySystem(
  db: BetterSQLite3Database<typeof schema>,
): Map<number, DeliveredUpdateSeed[]> {
  const visibleSystems = db
    .select({ id: schema.systems.id })
    .from(schema.systems)
    .where(eq(schema.systems.hidden, 0))
    .all()
    .map((row) => row.id);

  const visibleSystemSet = new Set(visibleSystems);
  const hiddenRows = db
    .select({
      systemId: schema.hiddenUpdates.systemId,
      pkgManager: schema.hiddenUpdates.pkgManager,
      packageName: schema.hiddenUpdates.packageName,
      newVersion: schema.hiddenUpdates.newVersion,
      active: schema.hiddenUpdates.active,
    })
    .from(schema.hiddenUpdates)
    .all();
  const hiddenKeysBySystem = new Map<number, Set<string>>();

  for (const row of hiddenRows) {
    if (row.active !== 1 || !visibleSystemSet.has(row.systemId)) continue;
    const keys = hiddenKeysBySystem.get(row.systemId) ?? new Set<string>();
    keys.add(
      `${row.pkgManager}\u0000${row.packageName}\u0000${row.newVersion}`,
    );
    hiddenKeysBySystem.set(row.systemId, keys);
  }

  const updatesBySystem = new Map<number, DeliveredUpdateSeed[]>();
  const updateRows = db
    .select({
      systemId: schema.updateCache.systemId,
      pkgManager: schema.updateCache.pkgManager,
      packageName: schema.updateCache.packageName,
      newVersion: schema.updateCache.newVersion,
    })
    .from(schema.updateCache)
    .all();

  for (const row of updateRows) {
    if (!visibleSystemSet.has(row.systemId)) continue;
    const hiddenKey = `${row.pkgManager}\u0000${row.packageName}\u0000${row.newVersion}`;
    if (hiddenKeysBySystem.get(row.systemId)?.has(hiddenKey)) continue;

    const updates = updatesBySystem.get(row.systemId) ?? [];
    updates.push({
      systemId: row.systemId,
      pkgManager: row.pkgManager,
      packageName: row.packageName,
      newVersion: row.newVersion,
    });
    updatesBySystem.set(row.systemId, updates);
  }

  return updatesBySystem;
}

function stripPendingUpdateEntries(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw);
    const next = {
      updates: [],
      unreachable: Array.isArray(parsed?.unreachable) ? parsed.unreachable : [],
      appUpdate:
        parsed?.appUpdate &&
        typeof parsed.appUpdate === "object" &&
        typeof parsed.appUpdate.remoteVersion === "string"
          ? parsed.appUpdate
          : null,
    };

    return next.unreachable.length > 0 || next.appUpdate
      ? JSON.stringify(next)
      : null;
  } catch {
    return null;
  }
}

function migrateNotificationUpdateDedupeState(
  db: BetterSQLite3Database<typeof schema>,
): void {
  if (!_sqlite) return;

  const status = db
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, NOTIFICATION_UPDATE_DEDUPE_MIGRATION_KEY))
    .get();

  if (status?.value === "true") return;

  const visibleUpdatesBySystem = buildVisibleDeliveredUpdatesBySystem(db);
  const visibleSystemIds = new Set(visibleUpdatesBySystem.keys());
  const notificationColumns = _sqlite
    .prepare("PRAGMA table_info(notifications)")
    .all() as Array<{ name?: string }>;
  const notificationColumnNames = new Set(
    notificationColumns.map((column) => column.name).filter(Boolean),
  );
  const notifyOnExpr = notificationColumnNames.has("notify_on")
    ? "notify_on"
    : `'["updates","appUpdates"]' AS notify_on`;
  const systemIdsExpr = notificationColumnNames.has("system_ids")
    ? "system_ids"
    : "NULL AS system_ids";
  const pendingEventsExpr = notificationColumnNames.has("pending_events")
    ? "pending_events"
    : "NULL AS pending_events";
  const notificationRows = _sqlite
    .prepare(
      `SELECT id, ${notifyOnExpr}, ${systemIdsExpr}, ${pendingEventsExpr} FROM notifications`,
    )
    .all() as Array<{
    id: number;
    notify_on: string | null;
    system_ids: string | null;
    pending_events: string | null;
  }>;

  for (const row of notificationRows) {
    if (!parseNotifyOnForMigration(row.notify_on).includes("updates")) {
      continue;
    }

    const scopedSystemIds = parseSystemIdsForMigration(row.system_ids);
    const deliveredRows: Array<
      typeof schema.notificationDeliveredUpdates.$inferInsert
    > = [];
    const deliveredKeys = new Set<string>();
    const candidateSystemIds =
      scopedSystemIds === null
        ? Array.from(visibleSystemIds)
        : scopedSystemIds.filter((systemId) => visibleSystemIds.has(systemId));

    for (const systemId of candidateSystemIds) {
      for (const update of visibleUpdatesBySystem.get(systemId) ?? []) {
        const key = deliveredUpdateSeedKey(update);
        if (deliveredKeys.has(key)) continue;
        deliveredKeys.add(key);
        deliveredRows.push({
          notificationId: row.id,
          systemId: update.systemId,
          pkgManager: update.pkgManager,
          packageName: update.packageName,
          newVersion: update.newVersion,
        });
      }
    }

    if (deliveredRows.length > 0) {
      db.insert(schema.notificationDeliveredUpdates)
        .values(deliveredRows)
        .onConflictDoNothing({
          target: [
            schema.notificationDeliveredUpdates.notificationId,
            schema.notificationDeliveredUpdates.systemId,
            schema.notificationDeliveredUpdates.pkgManager,
            schema.notificationDeliveredUpdates.packageName,
            schema.notificationDeliveredUpdates.newVersion,
          ],
        })
        .run();
    }

    if (row.pending_events) {
      db.update(schema.notifications)
        .set({ pendingEvents: stripPendingUpdateEntries(row.pending_events) })
        .where(eq(schema.notifications.id, row.id))
        .run();
    }
  }

  db.run(sql`
    INSERT INTO settings (key, value, description)
    VALUES (
      ${NOTIFICATION_UPDATE_DEDUPE_MIGRATION_KEY},
      'true',
      'Internal flag for channel-scoped package-version notification dedupe migration'
    )
    ON CONFLICT(key) DO UPDATE SET
      value = 'true',
      description = excluded.description,
      updated_at = datetime('now')
  `);
}

/**
 * Opens a database the server has already set up, without creating tables or
 * running migrations, for command-line tools that may run while the server is
 * up. Their writes wait for the server's to finish instead of failing.
 */
export function openExistingDatabase(dbPath: string): BetterSQLite3Database<typeof schema> {
  const sqlite = new BetterSqlite3(dbPath, { fileMustExist: true, timeout: 10_000 });
  if (!sqliteHasTable(sqlite, "users")) {
    sqlite.close();
    throw new Error(
      `${dbPath} has not been set up yet. Start the dashboard once before using this command.`,
    );
  }
  sqlite.exec("PRAGMA foreign_keys=ON");
  _sqlite = sqlite;
  _db = drizzle(sqlite, { schema });
  return _db;
}

export function getDb(): BetterSQLite3Database<typeof schema> {
  if (!_db) throw new Error("Database not initialized");
  return _db;
}

/**
 * Writes a consistent copy of the open database to `destination` with SQLite's
 * online backup, so it can run while the dashboard keeps reading and writing.
 */
export async function backupDatabaseTo(destination: string): Promise<void> {
  if (!_sqlite) throw new Error("Database not initialized");
  await _sqlite.backup(destination);
}

export function closeDatabase(): void {
  if (_sqlite) {
    _sqlite.close();
    _sqlite = null;
    _db = null;
  }
}
