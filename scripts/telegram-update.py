#!/usr/bin/env python3
"""Owner-confirmed stable updates for guarded user services. No shell or model."""
from __future__ import annotations
import argparse
import contextlib
import fcntl
import json
import os
from pathlib import Path
import pwd
import re
import sys
import time
import urllib.request
import uuid

import upgrade

ROOT = Path(os.environ.get("BLACKDOGBOT_DATA_DIR", Path.home() / ".blackdogbot")).absolute()
STATE = ROOT / "deploy"
STATUS = STATE / "telegram-update.json"
SOURCE = Path(__file__).resolve().parents[1]


def status(text):
    upgrade.write_json(STATUS, {"status": text, "updatedAt": int(time.time())})


def stable():
    req = urllib.request.Request("https://api.github.com/repos/" + upgrade.PROJECT + "/releases/latest",
                                 headers={"User-Agent": "BlackDogBot-upgrade"})
    with urllib.request.urlopen(req, timeout=15) as response:
        release = json.load(response)
    tag = release["tag_name"]
    if (release.get("draft") is not False or release.get("prerelease") is not False
            or not re.fullmatch(r"v\d+\.\d+\.\d+", tag)):
        raise ValueError("Invalid stable release")
    return tag, (release.get("body") or "")[:12000]


def plan(account):
    tag, changes = stable()
    args = upgrade.parser().parse_args(["apply", "--scope", "user", "--unit", "blackdogbot.service",
                                        "--data-dir", str(ROOT), "--revision", tag])
    if upgrade.select_saved_operation(args, account):
        raise ValueError("Unfinished upgrade requires review")
    if not upgrade.canonical_origin(SOURCE):
        raise ValueError("Unsupported source")
    op = upgrade.build_plan(args, account)
    if (not op["guarded"] or not op["service"]["wasActive"] or
            not upgrade.canonical_origin(Path(op["repo"])) or Path(op["previousPath"]) != Path(op["service"]["runtimeCwd"])):
        raise ValueError("Expected a guarded user service")
    installed = json.loads((Path(op["previousPath"]) / "package.json").read_text())["version"]
    newer = tuple(map(int, tag[1:].split("."))) > tuple(map(int, installed.split(".")))
    return op, {"version": tag, "revision": op["revision"], "installed": installed,
                "available": newer and op["revision"] != op["previousRevision"], "changes": changes}


@contextlib.contextmanager
def drain(pid, timeout=900):
    request = STATE / "update-request.json"
    ack = STATE / "update-ready.json"
    nonce = uuid.uuid4().hex
    deadline = time.monotonic() + timeout
    refresh = 0
    try:
        while time.monotonic() < deadline:
            if time.monotonic() >= refresh:
                upgrade.write_json(request, {"pid": pid, "nonce": nonce, "expires": int(time.time()*1000)+90000})
                refresh = time.monotonic()+30
            if ack.exists() and upgrade.read_json(ack) == {"nonce": nonce, "pid": pid}:
                yield
                return
            time.sleep(0.5)
        raise TimeoutError("Bot did not become idle")
    finally:
        request.unlink(missing_ok=True)
        ack.unlink(missing_ok=True)


def owner(chat, message=""):
    # Use the app's YAML dependency. Neither the token nor the config leaves
    # the child process. The sender must still be the configured owner.
    program = """
const fs = require('node:fs');
const t = require('yaml').parse(fs.readFileSync(process.argv[1], 'utf8')).telegram;
const chat = process.argv[2];
if (!t || String(t.ownerId)!==chat || !t.botToken ||
    (t.allowedUsers?.length && !t.allowedUsers.map(String).includes(chat))) process.exit(1);
if (process.argv[3]) fetch('https://api.telegram.org/bot'+t.botToken+'/sendMessage', {
  method:'POST', headers:{'Content-Type':'application/json'}, signal:AbortSignal.timeout(9000),
  body: JSON.stringify({chat_id:chat, text:process.argv[3]})
}).then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1));
"""
    upgrade.run(["node", "-e", program, str(ROOT / "config.yaml"), chat, message], cwd=SOURCE, timeout=15)


def install(account, revision):
    op, info = plan(account)
    current = Path(op["previousPath"])
    if info["revision"] != revision or not info["available"] or current != SOURCE:
        raise ValueError("The release or installation changed")
    status("Testing " + info["version"] + ". Current bot still running.")
    # Prepare before waiting. A failed test or busy bot leaves no interrupted
    # activation journal. apply_operation rechecks the validation receipt.
    with (STATE / "deploy.lock").open("a") as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        candidate = upgrade.prepare_candidate(Path(op["repo"]), STATE, revision, op["reference"],
                                              STATE / "reports" / ("prepare-" + revision[:12] + ".log"))
        if json.loads((candidate / "package.json").read_text())["version"] != info["version"][1:]:
            raise ValueError("Release metadata mismatch")
    status("Tests passed. Waiting for chats and jobs to finish.")
    service = op["service"]
    pid = upgrade.runtime_process_pid(int(service["properties"]["MainPID"]), account.pw_uid)
    with drain(pid):
        if (STATE / "current").resolve() != current or not upgrade.prepared(candidate, revision):
            raise ValueError("Release changed during preparation")
        status("Installing " + info["version"] + " and checking startup.")
        result = upgrade.apply_operation(op, account)
    if result["phase"] == "healthy":
        return True, "BlackDogBot " + info["version"] + " is healthy (" + revision[:12] + ")."
    if result["phase"] == "rolled_back":
        return False, "Startup checks failed. The previous version was restored."
    return False, "Update needs recovery. Inspect the upgrade journal before retrying."


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["plan", "apply", "status"])
    parser.add_argument("--revision")
    parser.add_argument("--chat")
    args = parser.parse_args()
    if args.action == "status":
        report = upgrade.read_json(STATUS) if STATUS.exists() else {"status": "No Telegram updates yet."}
        print(json.dumps(report))
        return 0
    if not os.geteuid():
        raise ValueError("Run as the service account")
    account = pwd.getpwuid(os.geteuid())
    if args.action == "plan":
        print(json.dumps(plan(account)[1]))
        return 0
    if not upgrade.SHA.fullmatch(args.revision or "") or not re.fullmatch(r"[1-9]\d{0,15}", args.chat or ""):
        raise ValueError("Invalid arguments")
    owner(args.chat)
    upgrade.private_directory(STATE)
    with (STATE / "upgrade.lock").open("a") as lock:
        try:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            status("Rechecking the approved release.")
            ok, text = install(account, args.revision)
        except TimeoutError:
            ok, text = False, "Timed out waiting for an idle bot. No restart. Retry /update later."
        except Exception as exc:
            ok, text = False, "Update stopped (" + type(exc).__name__ + "). Check the upgrade report and service journal."
        status(text)
    owner(args.chat, text)
    return 0 if ok else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:
        print("Update unavailable (" + type(error).__name__ + ").", file=sys.stderr)
        sys.exit(1)
