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
PENDING = ("web.1", "web-1")
RUNNING = (*PENDING, "cache")
STOPPED = "archived"


def marker(name):
    return HOME / (name + ".updated")


def image(name):
    return f"fixture/{name}:latest"


def report(apply, patterns):
    rows = []
    for index, name in enumerate(RUNNING):
        if patterns and not any(re.fullmatch(pattern, name) for pattern in patterns):
            continue
        stale = name in PENDING and not marker(name).exists()
        current = ("a" if stale else "b") * 63 + str(index)
        latest = "b" * 63 + str(index)
        if apply and stale:
            marker(name).touch()
        row = dict(name=name, image=image(name), update_available=stale)
        state = ("Updated" if apply else "Stale") if stale else "Fresh"
        row.update(image_id=current[-12:], latest_image_id=latest[-12:], state=state)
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
        for name in (*RUNNING, STOPPED):
            status = "Exited (0) 1 hour ago" if name == STOPPED else "Up 2 hours"
            print(args[3].replace("{{.Names}}", name).replace("{{.Image}}", image(name)).replace("{{.Status}}", status))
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
        monitor = targets[:1] == ["--monitor-only"]
        # Watchtower indents its report, and the upgrade command relies on that.
        print(json.dumps(report(not monitor, targets[1:] if monitor else targets), indent=2))
    else:
        sys.exit("Unsupported fixture command")


if __name__ == "__main__":
    main(Path(sys.argv[0]).name, sys.argv[1:])
