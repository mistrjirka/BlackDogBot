---
name: ssh
description: Use for SSH, remote shell commands, Docker on another machine, remote config edits, and file or folder transfers. Assume passwordless access unless the user says otherwise.
userInvocable: true
disableModelInvocation: false
---

# Remote work

For the first host check call ssh_run {"host":"user@host","script":"uname -n"} with the actual target. Continue using ssh_run for every remote command, including follow-up checks. Use ssh_edit for edits and ssh_copy for transfers. Never pass ssh or scp commands to run_cmd.

1. Pass the user's exact alias or user@host directly to the tool. Skip local configuration inspection. Assume passwordless access unless the user specifies otherwise. Do not ask for a password first. OpenSSH uses the bot account's ~/.ssh/config, keys, known_hosts and agent. Never read or print private keys.
2. Start with a read-only check. Confirm the machine and target before making changes. Pass a raw multiline script to ssh_run. For Docker set container. For Python set interpreter to python3. Do not build SSH strings, heredocs, or base64 wrappers.
3. Check ok, exitCode, stderr and truncated. If a command fails or times out, inspect state before retrying. Do not repeat an unchanged failure. Never disable host verification. If authentication fails, report which host failed. Only set auth="askpass" when the user requests password authentication. Use the operator's prompt outside chat. Never put passwords in arguments, scripts, messages or logs.

## Examples

- ssh_run {"host":"server","script":"uname -n\npwd"}
- ssh_run {"host":"server","container":"homeassistant","interpreter":"python3","script":"from pathlib import Path\nprint(Path('/config/configuration.yaml').is_file())"}
- ssh_edit {"host":"server","path":"/etc/app.conf","oldText":"interval=60","newText":"interval=90"}
- ssh_copy {"fromHost":"source","fromPath":"/srv/reports","toHost":"destination","toPath":"/tmp/reports-copy","recursive":true}

## Edit and verify

- Read the relevant lines first. Use ssh_edit for one exact replacement. Include enough context to match once. Preserve indentation and line boundaries. Inspect the preview. If it is right, repeat the same call with apply=true. For live config, keep a backup and validate a staged copy before changing the live file. Check the actual diff and validate again before restart.
- For local files use edit_file or apply_patch. For local commands use run_cmd. Check each result. A successful write does not prove a running service loaded the change.
- After an authorized reload, check fresh logs and the affected behavior. For Home Assistant check configuration, then verify the actual sensor state against its source after polling.
- If interrupted, inspect the current file and running service before claiming success. Do not resume a cancelled task unless asked.

## Copy

Omit the local endpoint's host. Use absolute paths and recursive=true for directories. Check the destination first. SCP can overwrite files, nest a folder inside an existing directory and follow symlinks. Prefer a new destination. Verify the result by comparing sizes or checksums. Copy keeps the original. Remove sources only for an explicitly requested move after verification.
