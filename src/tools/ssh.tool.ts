import { tool } from "ai";
import { z } from "zod";
import { absolutePath, destination, remoteScript, runOpenSSH, sshHost, sshSettings } from "./ssh-transport.js";

export const sshRunTool = tool({
  description: "Use for every SSH command, including the first host check. Set host to user@host or alias and script to the raw command. Assume passwordless SSH. Do not wrap the script in ssh, docker or a heredoc.",
  inputSchema: z.object({
    ...destination,
    interpreter: z.enum(["sh", "bash", "python3"]).default("sh"),
    script: z.string().min(1).max(512_000).describe("Literal multiline code. Shell runs with -e. No interactive stdin."),
  }).strict(),
  execute: async ({ interpreter, script, ...target }, { abortSignal }) => remoteScript(target, interpreter, script, abortSignal),
});

// JSON strings are also Python string literals. Never interpolate caller text
// into the shell or into a Python format string. Keep original line endings.
const replaceOnce = String.raw`
import difflib, os, shutil, stat, sys, tempfile
from pathlib import Path
p = Path(path)
info = p.lstat()
if stat.S_IMODE(info.st_mode) & (stat.S_ISUID | stat.S_ISGID):
    sys.exit("Privileged files are refused")
if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 4 * 1024 * 1024:
    sys.exit("Expected a single regular UTF-8 file up to 4 MiB. Links are refused.")
data = p.read_bytes()
text = data.decode("utf-8")
if "\x00" in text:
    sys.exit("Binary file refused")
if "\r\n" in text and "\n" not in text.replace("\r\n", ""):
    old, new = [s.replace("\r\n", "\n").replace("\n", "\r\n") for s in (old, new)]
start = text.find(old)
if start < 0 or text.find(old, start + 1) != -1:
    sys.exit("Expected exactly one match. Read the file again and include unique surrounding lines.")
updated = text[:start] + new + text[start + len(old):]
if updated == text:
    sys.exit("No change")
patch = difflib.unified_diff(text.splitlines(True), updated.splitlines(True), path, path, n=0)
print("".join(line if line.endswith("\n") else line + "\n\\ No newline at end of file\n" for line in patch), end="")
if not apply:
    print("Preview only. File unchanged.")
    sys.exit(0)
fd, name = tempfile.mkstemp(dir=p.parent)
try:
    with os.fdopen(fd, "wb") as out:
        out.write(updated.encode("utf-8"))
        out.flush()
        if (os.geteuid(), os.fstat(fd).st_gid) != (info.st_uid, info.st_gid):
            os.fchown(fd, info.st_uid, info.st_gid)
        shutil.copystat(p, name)
        os.utime(name, None)
        os.fsync(fd)
    current = p.lstat()
    if not os.path.samestat(info, current) or current.st_ctime_ns != info.st_ctime_ns or p.read_bytes() != data:
        sys.exit("Source changed during edit. File not replaced.")
    os.replace(name, p)
    print("Applied. Validate before reload.")
finally:
    if os.path.exists(name):
        os.unlink(name)
`;

export const sshEditTool = tool({
  description: "Preview one exact remote text replacement. Read first, review the diff, repeat with apply=true to replace atomically. Requires remote Python 3.",
  inputSchema: z.object({
    ...destination,
    path: absolutePath,
    oldText: z.string().min(1).max(256_000),
    newText: z.string().max(256_000),
    apply: z.boolean().default(false),
  }).strict(),
  execute: async ({ path, oldText, newText, apply, ...target }, { abortSignal }) => {
    const values = JSON.stringify([path, oldText, newText, Number(apply)]);
    return remoteScript(target, "python3", "path, old, new, apply = " + values + "\n" + replaceOnce, abortSignal);
  },
});

// SCP uses SFTP by default on OpenSSH 9+. -3 routes remote-to-remote through
// this host, so the two endpoints do not need each other's private keys.
const copyPath = absolutePath.refine(p => !/[*?[\]{}\\]/.test(p), "Use a literal path without glob characters.");
export const sshCopyTool = tool({
  description: "Copy a file or directory over SSH. Omit the local host, or give both hosts for remote-to-remote. SCP can overwrite files and follows symlinks. Source stays intact.",
  inputSchema: z.object({
    fromHost: sshHost.optional(),
    fromPath: copyPath,
    toHost: sshHost.optional(),
    toPath: copyPath,
    recursive: z.boolean().default(false).describe("Required for folders"),
    ...sshSettings,
  }).strict(),
  execute: async ({ fromHost, fromPath, toHost, toPath, recursive, ...settings }, { abortSignal }) => {
    if (!fromHost && !toHost) return { ok: false, error: "Specify at least one remote host." };
    if (fromHost === toHost && fromPath === toPath) return { ok: false, error: "Same source and destination." };
    const source = fromHost ? fromHost + ":" + fromPath : fromPath;
    const dest = toHost ? toHost + ":" + toPath : toPath;
    return runOpenSSH("scp", ["-3", ...(recursive ? ["-r"] : []), "--", source, dest], "", settings, abortSignal);
  },
});
