#!/usr/bin/env python3
"""Opt in to the local web UI without rewriting existing application settings."""
import argparse
import ipaddress
import json
import os
import secrets
from pathlib import Path

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, default=Path(os.environ.get("BLACKDOGBOT_DATA_DIR", Path.home()/".blackdogbot")))
    parser.add_argument("--host", default="127.0.0.1", help="Loopback or private VPN IPv4 address")
    parser.add_argument("--port", type=int, default=7011)
    parser.add_argument("--enable-guest", action="store_true", help="Create a chat-only guest password for an existing web installation")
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
    if args.enable_guest:
        if not settings.is_file() or settings.is_symlink():
            parser.error("Enable web chat in this data directory first")
        guest = root/"web"/"guest"
        if guest.parent.is_symlink() or guest.is_symlink():
            parser.error("Refusing to follow a linked account directory")
        guest.mkdir(mode=0o700,parents=True,exist_ok=True)
        password = guest/"password"
        if password.is_symlink():
            parser.error("Refusing to follow a linked password")
        try:
            with password.open("x") as f:
                f.write(secrets.token_urlsafe(24)+"\n")
        except FileExistsError:
            print("Keeping the existing guest password.")
        print("Restart the bot. Guest password file:",password)
        return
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
