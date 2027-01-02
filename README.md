# <img src="src/web/logo.svg" alt="" width="32" height="32" align="absmiddle"> BlackDogBot

[Optional web chat](docs/web-chat.md) uses the configured bot and browser tools. Existing installations can enable it after upgrading without rerunning the installer.

**Self-hosted AI assistant for Linux**, controlled through web chat, Telegram or Discord. BlackDogBot can use tools, browse the web, manage files, load reusable skills, and run scheduled tasks. It works with OpenAI-compatible local model servers as well as supported hosted providers.

BlackDogBot runs under your **systemd user session**. Its optional web services use Docker, and application updates use a tested release snapshot. Failed candidate validation can restore the previous release before message and task processing starts.

## Quick start (Linux)

Requirements: **Node.js 22.13.0+**, **Python 3.9+**, **Git**, **Bash**, and the **pnpm version declared in `package.json`** (installed by the wizard when needed). Docker Engine with the Compose plugin is optional but recommended for local web research. A running user systemd manager is required for the managed service.

```sh
curl -fsSL https://github.com/mistrjirka/BlackDogBot/releases/latest/download/blackdogbot-install.sh | sh
```

The bootstrap script clones the source into `~/.local/share/blackdogbot/source` and launches the interactive installer. It **does not use sudo**, does not overwrite an existing configuration, and asks for model, messaging, and optional Docker settings. The installer offers **three MCP servers** (SearXNG, Scrapling, Playwright), registers a **systemd user service**, and, by default, prepares a guarded tested release so future updates can roll back automatically. The pinned Docker images and Node MCP runtimes support both Linux AMD64 and ARM64.

For a review-before-execution installation, or when you want to inspect the exact script:

```sh
curl -fsSLo /tmp/blackdogbot-bootstrap.sh https://github.com/mistrjirka/BlackDogBot/releases/latest/download/blackdogbot-install.sh
less /tmp/blackdogbot-bootstrap.sh
sh /tmp/blackdogbot-bootstrap.sh
```

The release asset pins an exact tested commit. The `latest` download selects the newest published stable version. See [releases](docs/releases.md) for a fixed version and checksums. **Run the installer as your ordinary user, never as root.** Prompts require an interactive terminal.

Already have a checkout? Run `./install.sh` **only for a fresh installation**, not for upgrades. See the [installation guide](docs/installation.md).

## Web chat and passwords

Select web chat during installation. For existing bots, [upgrade first](docs/upgrade.md), then run `python3 scripts/web-chat.py` from the new release and restart the service. Web chat is optional and defaults to loopback.

The owner can [download files](docs/web-chat.md#download-files) from chat and [schedule recurring checks](docs/web-chat.md#schedule-a-recurring-check). Tool activity and thinking appear together as the bot works.

Open [web chat](http://127.0.0.1:7011/). On the server, run this command as the bot account after startup to get the **owner password**.

```sh
cat ~/.blackdogbot/web/password
```

After signing in, use **☰ → Change password** to choose your own password of at least 5 characters. The file shows the initial password only until you change it. Afterward it contains a hash. See [password recovery](docs/web-chat.md#change-or-reset-a-password) if you forget it.

The password selects the account. The owner has full bot tools, including host commands. To add a second person with separate history and model chat only, run these commands from the new release directory after active tasks finish.

```sh
python3 scripts/web-chat.py --enable-guest
systemctl --user restart blackdogbot.service
cat ~/.blackdogbot/web/guest/password
```

Share only the **initial guest password**. The guest can change it after signing in. Use **☰** to switch chats or sign out. Keep the HTTP interface on loopback or an encrypted private VPN. See [web chat setup](docs/web-chat.md) for remote access, custom data paths, password rotation and account limits.

## What it can do

- **Conversations** include mobile web chat, Telegram and Discord.
- **Live activity** shows tool arguments, elapsed time, results, errors and browser screenshots. Expand Activity to see model thinking and tool calls in order. Supported Qwen4 endpoints offer four thinking levels and the owner sees estimated tokens until compaction.
- **Tool use:** Terminal processes, persistent files, database operations, knowledge search, and connected MCP servers.
- **Web research:** SearXNG for discovering sources, Scrapling for JavaScript-rendered page extraction, Playwright MCP for interaction or fallback.
- **Scheduling:** Recurring and one-off jobs with explicit per-task tool permissions.
- **Skills:** Bundled and user-defined Markdown skills (`SKILL.md`), loaded as needed.
- **Long-running work:** Agent-driven task execution, context management, and recovery workflows.

A scheduled research job can, for example, search for recent articles with SearXNG, fetch and render them with Scrapling, then send a digest to Telegram. A task must explicitly list the tools it needs; unavailable tools cause a recorded failure rather than silent omission.

## Memory

A full-access chat with task lookup sees up to 12 enabled task names and IDs. A one-off question can reuse a saved task even after clearing the conversation. The model decides whether to inspect it. Each schedule can also keep a private method or pitfall in its own run history. This does not change delivery rules.

For the configured Telegram owner, private chat learning is on by default. After a successful reply, the active model can review a short excerpt of the request and answer, tool names, failure status and related topic labels. This costs one extra model request when idle. New work cancels the review. The review has no tools and receives no raw tool arguments or results. Sensitive turns are filtered on a best-effort basis. Avoid sharing credentials.

Learned notes are local to the chat under `knowledge/experience/`. BDB recalls up to six notes, including recent personal facts. It keeps up to 48 per category. Personal facts must quote the user. Methods expire from recall after 180 days and notes about failures after 30 days. Notes can be wrong. Check them with `/memory`.

| Telegram command | Effect |
|---|---|
| `/memory` or `/memory 2` | Show notes and their IDs, eight per page |
| `/memory forget ID` | Delete one note |
| `/memory off` or `/memory on` | Pause or resume automatic private learning and recall |
| `/memory clear` | Delete private learned notes |
| `/clear` | Clear the conversation and saved tool variables, keeping notes and schedules |

Deleting notes does not remove prior messages, logs or backups. The task catalog and task journals are independent of private notes.

## Remote work

The bundled [SSH skill](skills/ssh/SKILL.md) uses OpenSSH on the bot host. Full chats can use the tools. Give scheduled tasks only the tools they need. Read-only chats cannot use them.

- `ssh_run` sends a script to `sh`, `bash` or `python3` through stdin, optionally inside a remote Docker container.
- `ssh_edit` previews an exact replacement. Repeat with `apply=true` to replace a regular UTF-8 file of up to 4 MiB. The remote host needs Python 3. Validate application configuration separately.
- `ssh_copy` uses SCP with absolute paths. Use OpenSSH 9 or newer with SFTP. Two remote hosts transfer through the bot host. Recursive copies follow symlinks and may overwrite destination files.

Configure aliases, identity files, jump hosts and ports in the service user's `~/.ssh/config`. Verify host keys before the first run. The tools require trusted hosts and default to passwordless access. Make the SSH agent available to the service if needed.

For interactive authentication, set `SSH_ASKPASS` in the service environment to the absolute path of a trusted password prompt program accessible to the operator. Explicitly request password authentication to enable `auth="askpass"`. OpenSSH then calls the helper directly. Never include a password in chat, scripts, or tool arguments. Use unattended keys for schedules.

## Operation

```sh
systemctl --user status blackdogbot.service
journalctl --user -u blackdogbot.service -f
systemctl --user restart blackdogbot.service
docker compose -f ~/.blackdogbot/docker-compose.yaml ps
```

To keep the user service running after logout or boot without a user login, an administrator can optionally run `sudo loginctl enable-linger "$USER"`. This is not required for an ordinary logged-in session.

Settings, prompts, MCP registry, schedules, and runtime data live under `~/.blackdogbot/`. **Never commit `config.yaml`, `mcp-servers.json`, or `scrapling.env`**: they may contain credentials.

## Local agent tests

With the managed service running, use `pnpm ask:local -- --max-steps 12 --timeout 120 "What can PS4 firmware 12.50 run?"` to send a question in a fresh isolated chat through the authenticated Brain Interface. Add `--verbose` to inspect `run_code` calls and results. For repeatable tests, `--chat-id cli-NAME` selects an isolated chat. **New CLI chat IDs have no tool permissions until separately registered through the channel registry**; with `ignore` permission the model cannot call research tools. This executes real agent tools using normal permissions once authorized; it is **not** a security sandbox. Tests may queue while a Telegram run is active, and the CLI has a stop/timeout safeguard.

## Updates and rollback

Use the standalone upgrade command for older installations or the package command
from a current checkout.

~~~sh
pnpm upgrade:bot plan --repo /absolute/path/to/BlackDogBot
pnpm upgrade:bot apply --repo /absolute/path/to/BlackDogBot
~~~

The command prepares and tests an exact release, refreshes the supervisor, stops
the service, resolves supported legacy database paths, verifies a data snapshot,
and applies supported migrations. The candidate validates before it can process
messages or tasks. A failure before acceptance restores unchanged migration-owned
files and compatible previous code. A failure after acceptance stops for explicit
recovery because the bot may already have produced external effects.

Container updates are skipped by default by this entry point. Optional container
upgrades use separate canary checks and service-local rollback.

BlackDogBot checks GitHub for stable releases at startup and every six hours when a known private Telegram chat has full access and notifications enabled. Each eligible chat gets one alert per newer version with a link to the release. The bot remembers deliveries across restarts. Use `/notifications_enable` or `/notifications_disable` to control both scheduled alerts and release alerts. Installation requires confirmation.

For Telegram administration, set `telegram.ownerId` to your numeric user ID as a quoted string in `config.yaml` and restart the bot. Without it, management commands are disabled. See [owner setup](docs/commands.md#owner-and-updates). In a private owner chat, send `/update`, review the stable version, release notes and commit, then tap **Install** within five minutes. Check `/update_status` for progress. This requires a guarded systemd user service and the official repository. Active work can delay installation. `/update_prompts` only resets prompts.

### Public X posts and scheduled research

Existing SearXNG web tools gain public post reading with this application update on Linux x86-64 and ARM64. No additional container, account, API key or environment flag is needed. Search for public posts with `site:x.com inurl:status` plus your topic, then open a post link. The reader asks [X oEmbed](https://docs.x.com/x-for-websites/oembed-api) for public text and falls back to the normal reader. Embedded text can be shortened. Results can lag and this does not provide a complete X search, list feed, replies or private content.

For scheduled research, enable search and a page reader. Search previews show titles, links and engine warnings when available. The bot keeps full results for follow-up. At the first search it supplies a short reminder to inspect original reports and record gaps. The agent chooses what to open and whether to notify.

See [upgrading older installations](docs/upgrade.md), [release assets](docs/releases.md),
[guarded app updates](docs/guarded-self-update.md), and
[guarded Docker updates](docs/guarded-container-update.md). Do not rerun
`install.sh` over an existing installation.

## Documentation

| Guide | Covers |
|---|---|
| [Installation](docs/installation.md) | Prerequisites, interactive setup, optional Docker services |
| [Upgrading](docs/upgrade.md) | One upgrade command, older services, recovery |
| [Releases](docs/releases.md) | Versioned downloads, checksums, publication |
| [Configuration](docs/configuration.md) | Model providers, messaging, MCP, runtime paths |
| [Commands](docs/commands.md) | Telegram and Discord commands |
| [Web research](docs/web-research-backends.md) | SearXNG, Scrapling, Playwright routing |
| [Guarded self-update](docs/guarded-self-update.md) | Release snapshots, health checks, application rollback |
| [Data migrations](docs/data-migrations.md) | Historical task formats, explicit imports, scoped recovery |
| [Data backups](docs/data-backups.md) | Persistent-data snapshots, verification, staged restore |
| [Guarded container updates](docs/guarded-container-update.md) | Latest digest discovery, canaries, Docker rollback |
| [Architecture](docs/architecture.md) | Agent, services, skill and tool structure |
| [Testing](docs/testing.md) | TypeScript and Python regression tests |
| [Troubleshooting](docs/troubleshooting.md) | Diagnosing failed startup, MCP and scheduled jobs |

For source contributions, use the declared pnpm version and run `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test:fast`, `pnpm test:python`, and `pnpm build`. GitHub CI runs these checks on Linux with Node 22, 24, and 26. Version tags publish release assets only after the same checks pass. See [testing](docs/testing.md) and [code style](docs/code-style.md).

## License

GPL-2.0 — see [LICENSE](LICENSE).

Programmatic tool calling: [blackboard and data-only `run_code`](docs/programmatic-tool-calling.md).
