#!/usr/bin/env python3
"""Opt in to the local web UI without rewriting existing application settings."""
import argparse
import ipaddress
import json
import os
from pathlib import Path

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, default=Path(os.environ.get("BLACKDOGBOT_DATA_DIR", Path.home()/".blackdogbot")))
    parser.add_argument("--host", default="127.0.0.1", help="Loopback or private VPN IPv4 address")
    parser.add_argument("--port", type=int, default=7011)
    args = parser.parse_args()
    root = args.data_dir
    if not root.is_absolute() or not (root/"config.yaml").is_file():
        parser.error("Select an existing installation with --data-dir /absolute/path")
    ip = ipaddress.IPv4Address(args.host)
    if not (ip.is_loopback or (ip.is_private and not ip.is_reserved and not ip.is_unspecified and not ip.is_link_local)) or not 1024 <= args.port <= 65535:
        parser.error("Choose loopback or a private IPv4 address and an unprivileged port")
    settings = root/"web-chat.json"
    os.umask(0o077)
    payload = {"host":str(ip),"port":args.port}
    try:
        with settings.open("x") as f:
            json.dump(payload, f)
    except FileExistsError:
        if settings.is_symlink() or json.loads(settings.read_text()) != payload:
            parser.error("Existing web settings differ. Review " + str(settings))
    print(f"Restart the bot, then open http://{ip}:{args.port}/")
    print("Access key file:", root/"web/password")

if __name__ == "__main__":
    main()
