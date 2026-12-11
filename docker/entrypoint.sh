#!/bin/bash
set -e

echo "Starting Linux Update Dashboard..."

# Shared by the regular image, which starts as root, gives the data directory
# to 'node' (1000:1000) and then runs the app as that user with gosu, and the
# rootless image (LUDASH_IMAGE_VARIANT=rootless), which starts as 'node'. The
# app never runs as root: anything that would prevent the switch to 'node'
# stops the container with a message that says how to fix it.

# Tests point this at a fake /proc.
proc_dir="${_LUDASH_TEST_PROC_DIR:-/proc}"

db_path="${LUDASH_DB_PATH:-/data/dashboard.db}"
data_dir="$(realpath -m "$(dirname "$db_path")")"
db_path="$data_dir/$(basename "$db_path")"

# The regular image started as root drops to 'node' before it runs the app.
drops_to_node=false
if [ "$(id -u)" == "0" ] && [ "$LUDASH_IMAGE_VARIANT" != "rootless" ]; then
    drops_to_node=true
fi

# The user the app will run as.
if [ "$drops_to_node" == "true" ]; then
    app_uid="$(id -u node)"
    app_gid="$(id -g node)"
else
    app_uid="$(id -u)"
    app_gid="$(id -g)"
fi

# Runs a test as the user the app will run as.
app_test() {
    if [ "$drops_to_node" == "true" ]; then
        gosu node test "$@"
    else
        test "$@"
    fi
}

# Whether a path exists. Root without CAP_DAC_OVERRIDE (cap_drop: ALL with
# only CHOWN, SETUID and SETGID added) cannot look into a directory that
# belongs to 'node', so the app user looks as well.
exists() {
    [ -e "$1" ] || app_test -e "$1"
}

# Stops the container with a message.
fail() {
    local line
    for line in "$@"; do
        echo "$line" >&2
    done
    exit 1
}

# Reports a data directory, or a file in it, that the app user cannot use, and
# exits.
fail_not_accessible() {
    local target="$1" access="$2"
    echo "ERROR: $target is not $access by user $app_uid:$app_gid." >&2
    if [ "$LUDASH_IMAGE_VARIANT" == "rootless" ]; then
        fail "The rootless image does not change file ownership. Give the data to the container user on the host:" \
            "  sudo chown -R $app_uid:$app_gid /path/to/your/data" \
            "For a named volume, for example:" \
            "  docker run --rm -v ludash_data:/data alpine chown -R $app_uid:$app_gid /data" \
            "On Kubernetes, set securityContext.fsGroup: $app_gid on the pod." \
            "Alternatively use the regular image tag, which fixes the ownership at startup."
    elif [ "$drops_to_node" == "true" ]; then
        fail "The container could not give it to that user, for example because of a read-only mount, NFS with root_squash," \
            "or a missing CHOWN capability. Fix the ownership on the host: sudo chown -R $app_uid:$app_gid /path/to/your/data"
    else
        fail "Either remove the 'user:' setting from your compose file to let the container fix the ownership at startup," \
            "or give the data to that user on the host: sudo chown -R $app_uid:$app_gid /path/to/your/data"
    fi
}

# Stops the container if the app user cannot use the data directory or the
# files in it that the app needs.
check_data_access() {
    if ! app_test -w "$data_dir" || ! app_test -x "$data_dir"; then
        fail_not_accessible "$data_dir" "writable"
    fi
    # A root-owned database in a writable directory would otherwise fail later
    # with a less helpful SQLite "readonly" or EACCES error.
    local file
    for file in "$db_path" "$db_path-wal" "$db_path-shm" "$db_path-journal"; do
        if exists "$file" && { ! app_test -r "$file" || ! app_test -w "$file"; }; then
            fail_not_accessible "$file" "writable"
        fi
    done
    # Read on every start; without them stored credentials cannot be decrypted
    # and sessions cannot be verified.
    for file in "$data_dir/.secret_key" "$data_dir/.encryption_salt"; do
        if exists "$file" && ! app_test -r "$file"; then
            fail_not_accessible "$file" "readable"
        fi
    done
    # A restore scheduled from Settings > Backup is applied at startup.
    if exists "$data_dir/restore-pending" && { ! app_test -w "$data_dir/restore-pending" || ! app_test -x "$data_dir/restore-pending"; }; then
        fail_not_accessible "$data_dir/restore-pending" "writable"
    fi
}

# Stops the container if the app user cannot read a secret or CA file. Node
# ignores an unreadable NODE_EXTRA_CA_CERTS with only a warning, which would
# break OIDC with a private CA later.
check_file_access() {
    local name path
    while IFS= read -r name; do
        path="${!name}"
        if [ -n "$path" ] && exists "$path" && ! app_test -r "$path"; then
            fail "ERROR: $name ($path) is not readable by user $app_uid:$app_gid." \
                "Make it readable for that user, for example with mode 0444 or owner $app_uid."
        fi
    done < <(compgen -e | grep -E '^(LUDASH_[A-Z0-9_]+_FILE|NODE_EXTRA_CA_CERTS)$' || true)
}

# Directories that must not be given to 'node'. Only the database directory
# and what is below it change owner, so a directory of its own below a shared
# directory, such as /var/lib/ludash or /srv/ludash, is fine.
is_system_dir() {
    case "$1" in
        # Software, kernel interfaces and secrets, with everything below them.
        /bin|/bin/*|/boot|/boot/*|/dev|/dev/*|/etc|/etc/*|/lib|/lib/*|/lib64|/lib64/*) return 0 ;;
        /proc|/proc/*|/sbin|/sbin/*|/sys|/sys/*|/usr|/usr/*|/run/secrets|/run/secrets/*) return 0 ;;
        /app|/app/dist|/app/dist/*|/app/node_modules|/app/node_modules/*|/app/assets|/app/assets/*) return 0 ;;
        # Shared directories that hold other content themselves.
        /|/home|/media|/mnt|/opt|/root|/run|/run/lock|/srv|/tmp) return 0 ;;
        /var|/var/backups|/var/cache|/var/lib|/var/local|/var/lock|/var/log|/var/mail|/var/opt|/var/run|/var/spool|/var/tmp) return 0 ;;
    esac
    return 1
}

if [ "$drops_to_node" == "true" ]; then
    # gosu needs SETUID and SETGID, which cap_drop: ALL removes. Without this
    # check the first 'gosu node test' would fail with a misleading message.
    if ! gosu node true 2>/dev/null; then
        fail "ERROR: the container cannot switch from root to user node ($app_uid:$app_gid) to run the dashboard." \
            "It lacks the SETUID and SETGID capabilities, for example because of cap_drop: ALL." \
            "Either add the capabilities the regular image needs at startup:" \
            "  cap_drop: [ALL]" \
            "  cap_add: [CHOWN, SETUID, SETGID]" \
            "or use the rootless image (tag latest-rootless), which needs no capabilities."
    fi
    if is_system_dir "$data_dir"; then
        fail "ERROR: the database directory $data_dir is a system directory, which the container does not give to user node." \
            "Set LUDASH_DB_PATH to a file in a directory of its own, such as /data/dashboard.db."
    fi
    port="${LUDASH_PORT:-3001}"
    unprivileged_start="$(cat "$proc_dir/sys/net/ipv4/ip_unprivileged_port_start" 2>/dev/null || echo 1024)"
    if [[ "$port" =~ ^[0-9]+$ ]] && [[ "$unprivileged_start" =~ ^[0-9]+$ ]] && [ "$port" -lt "$unprivileged_start" ]; then
        fail "ERROR: LUDASH_PORT $port is a privileged port here (for example with host networking), which user node cannot use." \
            "Use a port from $unprivileged_start up, or keep the default port and publish it as $port with -p $port:3001 instead of host networking."
    fi

    mkdir -p "$data_dir" 2>/dev/null || true

    # Mount points below the data directory, such as a shared directory
    # mounted at /data/backups. -xdev only skips other file systems, not a bind
    # mount from the same one, so they are skipped by path as well. The
    # mountinfo field escapes space, tab, newline and backslash as octal.
    nested_mount_args=()
    if [ -r "$proc_dir/self/mountinfo" ]; then
        while read -r _ _ _ _ mount_point _; do
            mount_point="${mount_point//\\040/ }"
            mount_point="${mount_point//\\011/$'\t'}"
            mount_point="${mount_point//\\012/$'\n'}"
            mount_point="${mount_point//\\134/\\}"
            case "$mount_point" in
                "$data_dir"/*)
                    # A literal path for find -path: escape its glob characters.
                    mount_point="${mount_point//\\/\\\\}"
                    mount_point="${mount_point//\*/\\*}"
                    mount_point="${mount_point//\?/\\?}"
                    mount_point="${mount_point//\[/\\[}"
                    nested_mount_args+=(-path "$mount_point" -o)
                    ;;
            esac
        done < "$proc_dir/self/mountinfo"
    fi

    # Give the data to 'node'. This is necessary because Docker creates a
    # missing bind-mounted directory as root, and because versions before ran
    # the app as root. Only entries that do not already belong to 'node' are
    # changed, so later starts are fast and a correctly owned read-only mount
    # produces no errors. Other mounts below the directory, mount point
    # included, are neither changed nor entered, apart from the files the app
    # uses. -h changes symlinks, never their targets. Failures, such as a
    # read-only mount, do not stop startup here; whether 'node' can use what it
    # must is checked below.
    # Directories are changed after their contents (reverse order of the
    # sorted paths, as -depth cannot be combined with -prune): root without
    # CAP_DAC_OVERRIDE cannot enter a 0700 directory once it belongs to 'node'.
    chown_errors="$(
        {
            for file in "$db_path" "$db_path-wal" "$db_path-shm" "$db_path-journal" \
                    "$data_dir/.secret_key" "$data_dir/.encryption_salt"; do
                if [ -e "$file" ] && { [ "$(stat -c %u "$file")" != "$app_uid" ] || [ "$(stat -c %g "$file")" != "$app_gid" ]; }; then
                    chown -h "$app_uid:$app_gid" "$file" || true
                fi
            done
            find "$data_dir" -xdev \( "${nested_mount_args[@]}" -false \) -prune \
                -o \( \! -uid "$app_uid" -o \! -gid "$app_gid" \) -print0 \
                | LC_ALL=C sort -rz \
                | xargs -0r chown -h "$app_uid:$app_gid" || true
        } 2>&1
    )"
    if [ -n "$chown_errors" ]; then
        echo "WARNING: could not change the ownership of everything in $data_dir:"
        echo "$chown_errors" | head -n 5 | sed 's/^/  /'
    fi

    check_data_access
    check_file_access
elif [ "$(id -u)" != "0" ]; then
    if [ -d "$data_dir" ]; then
        check_data_access
    fi
else
    echo "WARNING: the rootless image is running as root. Files created now will be owned by root."
fi

# Execute the main command, as 'node' in the regular image (the rootless image
# does not include gosu)
if [ "$drops_to_node" == "true" ]; then
    exec gosu node "$@"
else
    exec "$@"
fi
