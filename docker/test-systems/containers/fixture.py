#!/usr/bin/python3
"""Offline engine CLI and Watchtower responses sharing one resettable inventory."""
import base64
import json
import os
import re
import socket
import sys
from pathlib import Path

HOME = Path("/home/testuser")
# The first two names also test literal dots in Watchtower's regex filters.
RUNNING = ("web.1", "web-1", "cache")
STOPPED = "archived"
PENDING = ("web.1", "web-1", STOPPED)
CONTAINERS = (*RUNNING, STOPPED)
SOURCE = "https://example.com/fixture"
# Version and source labels before and after an update. Only web.1 names its own version:
# web-1 has no labels, cache inherited its version, and archived only repeats its tag.
LABELS = {"web.1": (("1.0.0", SOURCE), ("1.1.0", SOURCE)), "cache": (("24.04", None),) * 2,
          "archived": (("latest", SOURCE),) * 2}


def marker(name):
    return HOME / (name + ".updated")


def image(name):
    return f"fixture/{name}:latest"


def image_id(name, updated=None):
    if updated is None:
        updated = name not in PENDING or marker(name).exists()
    return str(CONTAINERS.index(name)) + ("b" if updated else "a") * 63


def container_id(name):
    return str(CONTAINERS.index(name)) + "c" * 63


def inspect_images(ids):
    """Print the details that the dashboard asks for. An unknown ID fails, but does not hide the others."""
    status = 0
    for wanted in ids:
        found = [(name, updated) for name in CONTAINERS for updated in (False, True)
                 if image_id(name, updated).startswith(wanted.removeprefix("sha256:"))]
        if len(found) != 1:
            status = 1
            continue
        name, updated = found[0]
        digest = f"fixture/{name}@sha256:" + image_id(name, updated)[::-1]
        print("@image", json.dumps(["sha256:" + image_id(name, updated), [digest], *LABELS.get(name, ((), ()))[updated]]))
    return status


def report(apply, patterns, names):
    rows = []
    for name in names:
        if patterns and not any(re.fullmatch(pattern, name) for pattern in patterns):
            continue
        stale = name in PENDING and not marker(name).exists()
        current = image_id(name)
        latest = image_id(name, True)
        if apply and stale:
            marker(name).touch()
        row = dict(name=name, image=image(name), update_available=stale)
        state = ("Updated" if apply else "Stale") if stale else "Fresh"
        row.update(image_id=current[:12], latest_image_id=latest[:12], state=state)
        rows.append(row)
    return {"containers": rows}


def main(engine, args):
    if args == ["init"]:
        # Provide a real socket for the dashboard's preflight, isolated from the host.
        path = HOME / "engine.sock"
        path.unlink(missing_ok=True)
        with socket.socket(socket.AF_UNIX) as sock:
            sock.bind(str(path))
    elif args == ["reset"]:
        (HOME / "require-auth").unlink(missing_ok=True)
        for name in PENDING:
            marker(name).unlink(missing_ok=True)
    elif args == ["require-auth"]:
        (HOME / "require-auth").touch()
    elif args == ["ps"]:
        return
    elif len(args) == 4 and args[:3] == ["ps", "-a", "--format"]:
        for name in CONTAINERS:
            status = "Exited (0) 1 hour ago" if name == STOPPED else "Up 2 hours"
            print(args[3].replace("{{.Names}}", name).replace("{{.Image}}", image(name))
                  .replace("{{.ID}}", container_id(name)[:12]).replace("{{.Status}}", status))
    elif args[:3] == ["container", "inspect", "--format"]:
        for name in (name for name in CONTAINERS if container_id(name)[:12] in args[4:]):
            print(args[3].replace("{{.Id}}", container_id(name)).replace("{{.Image}}", "sha256:" + image_id(name))
                  .replace("{{.Config.Image}}", image(name)))
    elif args[:3] == ["image", "inspect", "--format"]:
        sys.exit(inspect_images(args[4:]))
    elif args[:1] == ["run"]:
        path = "/var/run/docker.sock" if engine == "docker" else f"/run/user/{os.getuid()}/podman/podman.sock"
        if args[2] != "--name" or not re.fullmatch(r"ludash-watchtower-[a-f0-9-]{36}", args[3]):
            sys.exit("Expected a named helper")
        prefix = ["run", "--rm", "--name", args[3], "--label", "com.centurylinklabs.watchtower.enable=false",
                  "-v", path + ":/var/run/docker.sock"]
        if (HOME / "require-auth").exists():
            mount = args[len(prefix) + 1]
            match = re.fullmatch(r"type=bind,source=([^,]+),target=/config\.json,readonly", mount)
            if not match:
                sys.exit("Expected read-only registry configuration")
            config = Path(match[1])
            auth = base64.b64encode(b"robot:fixture-token").decode()
            if config.stat().st_mode & 0o077 or json.loads(config.read_text()) != {"auths": {"registry.example.com:5000": {"auth": auth}}}:
                sys.exit("Invalid registry credentials or permissions")
            prefix.extend(["--mount", mount])
        if args[:len(prefix)] != prefix or not args[len(prefix)].startswith("docker.io/nickfedor/watchtower:"):
            sys.exit("Expected a disposable Watchtower container with the fixture socket")
        flags = args[len(prefix) + 1:]
        if flags[:3] != ["--run-once", "--porcelain", "json"]:
            sys.exit("Expected one-shot JSON output")
        targets = flags[3:]
        names = RUNNING
        if targets[:1] == ["--include-stopped"]:
            names = CONTAINERS
            targets = targets[1:]
        if targets and targets[0].startswith("--disable-containers="):
            excluded = targets.pop(0).split("=", 1)[1].split(",")
            names = [name for name in names if name not in excluded]
        monitor = targets[:1] == ["--monitor-only"]
        # Watchtower indents its report, and the upgrade command relies on that.
        print(json.dumps(report(not monitor, targets[1:] if monitor else targets, names), indent=2))
    else:
        sys.exit("Unsupported fixture command")


if __name__ == "__main__":
    main(Path(sys.argv[0]).name, sys.argv[1:])
