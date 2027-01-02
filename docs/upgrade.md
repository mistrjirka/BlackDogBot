# Upgrade an existing installation

[Optional web chat](web-chat.md) uses the configured bot and browser tools. Existing installations can enable it after upgrading without rerunning the installer.

Use `upgrade.py` for an existing bot. `install.sh` remains a fresh-install command and does not replace an existing configuration.

## Owner-initiated Telegram upgrade

On an existing guarded `blackdogbot.service` user installation, configure the [Telegram owner](commands.md#owner-and-updates) and send `/update`. The update runs in the separate `blackdogbot-update.service` user unit. It checks the confirmed stable commit again, tests a candidate with frozen dependencies, and waits up to 15 minutes for an idle window. The supervisor uses the normal backup, startup and rollback checks. Containers stay unchanged. Use `/update_status` to read the last reported phase. If the service manager interrupted an update, inspect the existing upgrade journal before retrying. Telegram cannot resume an unfinished operation.

## Normal upgrade

Run commands as the account that owns the bot and its data. Python 3.9 or newer, Node.js 22.13.0 or newer, the release's exact pnpm version, Git, and a working systemd user manager are required. The upgrader checks these before stopping the bot.

From a current source checkout:

```sh
pnpm upgrade:bot -- plan --revision v0.5.0
pnpm upgrade:bot -- apply --revision v0.5.0
```

A version tag is resolved to a full commit before preparation. A full 40-character commit SHA is also accepted. Branch names such as `main` are rejected. Without `--revision`, the upgrader selects the latest published stable GitHub release. If that lookup fails, provide an explicit reviewed tag or SHA. A nonstandard Git origin always requires an explicit revision.

`plan` inspects the installation and resolves the revision. It does not fetch a worktree, install dependencies, write upgrade state, edit configuration, or change service state. It prints the selected source, commit, service, account, data directory, and actual runtime directory. Environment variable names are shown. Their values remain private.

To select an installation explicitly:

```sh
python3 scripts/upgrade.py plan \
  --repo /absolute/path/to/BlackDogBot \
  --scope user --unit blackdogbot.service \
  --data-dir /home/YOUR_USER/.blackdogbot \
  --revision v0.5.0
```

Use the same options with `apply`. If automatic discovery finds more than one service or data directory, it stops and requests these specific options.

## Start from an older checkout

Older versions do not contain this command. Download the standalone script from a reviewed release. It requires only Python's standard library before it prepares the release:

```sh
mkdir -m 700 blackdogbot-upgrade-v0.5.0
cd blackdogbot-upgrade-v0.5.0
curl --fail --location --output blackdogbot-upgrade.py \
  https://github.com/mistrjirka/BlackDogBot/releases/download/v0.5.0/blackdogbot-upgrade.py
curl --fail --location --output SHA256SUMS \
  https://github.com/mistrjirka/BlackDogBot/releases/download/v0.5.0/SHA256SUMS
sha256sum --check --ignore-missing SHA256SUMS
python3 blackdogbot-upgrade.py plan --repo /absolute/path/to/BlackDogBot --revision v0.5.0
python3 blackdogbot-upgrade.py apply --repo /absolute/path/to/BlackDogBot --revision v0.5.0
```

Use a Git checkout as `--repo`. GitHub's automatic source archives do not contain the Git metadata that the upgrade process needs. The script leaves that checkout on its existing branch and creates separate detached worktrees for prepared releases.

## What application changes

1. Resolve the selected tag or SHA against the checkout's origin.
2. Prepare a separate candidate worktree and install frozen dependencies.
3. Run type checking, the fast test suite, Python tests, and the build.
4. Preserve the installed upgrade supervisor in a private journal, then replace it atomically with the tested copy.
5. Inspect migrations and backup coverage while the current bot still runs.
6. Stop the bot and verify that its process has exited.
7. Correct any supported legacy database path, create and verify the data backup, and apply data migrations.
8. Start the candidate with external processing held. Accept it only after the guarded startup checks pass.

Optional containers are not updated by this application upgrade. Configuration is preserved. A supported database-path migration can change the configured database path to an absolute path. Its transaction keeps the original configuration and database for recovery.

An unchanged, tested revision is reused. A repeated upgrade to the active revision checks its activation receipt and health. It does not silently approve a release with an incomplete activation.

If a previous download failed, check the saved phase and revision with
`plan` before selecting a new version. For a failed `planned` operation with
no prepared candidate or service changes, use `recover --state` with that
operation's deployment directory to close it. Then plan the new release.
Do not delete the deployment journal or disable integrity checks.

## Startup after a crash

The fresh installer and the standalone upgrader install
`30-blackdogbot-restart.conf` for the user service. The upgrader preserves
an existing file with that name. A Telegram update runs the updater shipped
with the old version. Use the new standalone updater when upgrading from a
version without this policy.

The daemon [checks the owner of a leftover runtime lock](data-migrations.md#after-a-power-loss).
If it cannot safely acquire the lock, it exits with status 78. With the new
policy systemd stops there, even for `Restart=always`. For other failures
systemd allows five starts in 120 seconds. Hitting this limit leaves the unit
failed until a new start is requested. Rollback gives the previous release
a fresh start budget.

Check the effective settings and error before restarting:

```sh
systemctl --user show blackdogbot.service -p RestartPreventExitStatus -p StartLimitIntervalUSec -p StartLimitBurst -p Result
journalctl --user -u blackdogbot.service -n 40
```

After resolving the problem, run `systemctl --user reset-failed blackdogbot.service`
and then `systemctl --user start blackdogbot.service`.

## Older service layouts

| Existing layout | Upgrade behavior |
| --- | --- |
| Guarded user service | Reuse its service and release pointer. Refresh the independent supervisor from the tested candidate. |
| Direct-checkout user service | Freeze the previous clean checkout as a fallback. Add a dedicated service override and a stable launcher. Preserve the original service file. |
| System service running as the data owner | Prepare and test first. Print one explicit administrator command to stop, disable, and mask the old system service. Then create the user service and activate the candidate. |
| System service running as root, or an unsupported custom unit | Stop with an explanation. Do not change ownership, invent a service, or rewrite the custom unit. |

A normal system service file is owned by root. That is expected. The supported system-service case is determined by `User=` and the running process owner. The application and data must belong to that non-root account.

Direct-checkout conversion requires clean tracked source. The fallback records its source revision and original runtime working directory. This matters when an old configuration uses a relative path or a literal `~` directory. The previous code runs from the preserved worktree while retaining the original working directory. The original checkout is left intact. Recovery refuses to restart that original checkout if it has changed since preparation.

The process inspection follows the actual bot Node process below a pnpm or shell parent. It requires a single matching process with the same owner and control group. An ambiguous process tree blocks the upgrade.

### System-service handoff

Run the normal `apply` command as the service account. When administrative access is needed, the result has status `administrator_required` and includes:

- `administratorCommand`: the exact narrow command to execute as an administrator.
- `nextCommand`: the exact unprivileged command to resume the prepared upgrade.
- `journal`: the private upgrade record.

The administrator command verifies the reviewed unit fingerprint before changing it. It preserves the original unit and drop-ins, stops the complete service, disables its boot link, and masks it. For a service that previously started at boot, it enables user lingering if required so the replacement user service can also start at boot. It records the previous lingering state.

The normal upgrader never executes `sudo`, asks for a hidden password, or changes root-owned data. An administrator must explicitly run the printed command. The full upgrade command must not run as root.

The old system unit must remain masked before the replacement can start. An active or enabled competing bot unit blocks the upgrade. Custom service hooks, environment files, privileged identities, nonstandard groups, and unsupported system-unit settings need a separate reviewed conversion.

## Database selection

Normally, the upgrader discovers the old database from the actual runtime directory and configuration. If multiple populated databases make that ambiguous, inspect the choices and select the intended source explicitly:

```sh
python3 scripts/upgrade.py apply \
  --state /absolute/data/directory/deploy \
  --database-source /absolute/path/to/the/existing/lancedb
```

A new source choice is accepted only before data migration starts. `--runtime-cwd` can supply a verified directory for a stopped service. For a running service, it must match the actual bot process directory. Paths must be absolute.

`--import-legacy-tasks` explicitly authorizes importing supported old tasks. The default plan still refuses unresolved or ambiguous legacy data. Review the migration report before using that option.

## Resume or recover

Every apply operation has a private journal under `DATA/deploy/upgrades/u-.../`. The result prints its exact path and recovery command. Logs and original file copies can contain private settings. Keep them private.

After an interrupted preparation or activation, repeat the same command. The saved revision stays pinned. To select the saved operation directly:

```sh
python3 scripts/upgrade.py apply --state /absolute/data/directory/deploy
```

The upgrader reuses verified candidate work, completes interrupted atomic file updates, and asks the guard to resume a pending activation. It refuses to overwrite files that another edit changed after preparation. An interrupted administrator step can be repeated using the same printed administrator command.

If an older upgrade reports `activation_committed_unhealthy` and the user journal is empty, check the accepted service before retrying. On hosts with volatile journals, the service owner needs read access to the matching system journal entries. If the service was stopped, inspect the report and restart the accepted service explicitly once safe. Run the command above with the **updated standalone upgrader** and the same state directory. The old candidate's own upgrader still checks only the user journal. Wait for a healthy result before selecting another revision.

If the candidate failed before acceptance and the guard restored compatible data, recover the previous service layout with:

```sh
python3 scripts/upgrade.py recover --state /absolute/data/directory/deploy
```

For a direct user-service conversion, recovery stops the temporary launcher, restores the saved files, reloads systemd, and restarts the original service if it was running before. For a system-service conversion, recovery first stops and disables the replacement user service, then prints the administrator restore command. That command verifies the user service is stopped and disabled before restoring the original system unit, enabled state, and lingering state. Repeat `recover` afterward to close the saved operation.

If database rollback is incomplete, a newer edit conflicts with a preserved file, or the candidate was already accepted, automatic old-service recovery is blocked. The deployment report identifies the remaining recovery action. After acceptance, the bot may have consumed messages or performed work. Switching old code and data automatically would lose that evidence, so the service remains stopped when accepted startup is unhealthy.

Do not remove activation records or migration journals to force startup. Preserve the report, repair the recorded cause, and resume the same activation or perform the documented data recovery.

## Exit status

- `0`: plan succeeded, upgrade is healthy, or recovery completed.
- `2`: a prepared operation needs the printed administrator step or further recovery.
- `1`: an operation was blocked or failed. Its private journal remains available.
