# BlackDogBot Commands Guide

## Telegram Commands

### Owner and updates

Set `telegram.ownerId` to your numeric Telegram user ID as a quoted string
in the existing `config.yaml`. Keep your existing bot token. If
`telegram.allowedUsers` is set and nonempty, include the owner in that list.
Restart the bot after editing the config.

```yaml
telegram:
  ownerId: "123456789"
  allowedUsers: ["123456789"]
```

Only the owner can manage releases, models, MCP servers, prompts and factory
resets. Send those commands directly in a private chat with full permission.
Without an explicit owner these commands stay disabled. Existing saved chats,
first contact and release alerts never confer ownership. This restriction
covers Telegram commands. Review tool permissions separately for agent access.

1. Send `/update` with no arguments. The bot checks the latest stable release
   and shows the version, commit and release notes.
2. Tap **Install** within five minutes or **Cancel**. Another check or bot restart
   invalidates the previous buttons.
3. Send `/update_status` to check progress or the last outcome.

The updater runs in a separate systemd user unit. It tests the pinned commit,
waits for idle chats and scheduled jobs, then restarts the bot and checks
startup. Retry messages that arrive during the brief restart when prompted.
Telegram updates require an existing guarded user service and the official
repository. See the [upgrade guide](upgrade.md) for other installations.

### Command reference

| Command | Description |
|---------|-------------|
| `/start` | Initialize the bot for the chat. |
| `/help` | Show command help. |
| `/clear` | Clear conversation history for this chat. |
| `/cancel` | Stop the current generation and clear the active prompt. |
| `/steer <message>` | Explicitly steer the current run. Mid-run text messages are steered automatically. |
| `/queue <message>` | Queue a message until the current run finishes instead of steering it. |
| `/update` | Preview the latest stable application release and confirm installation. |
| `/update_status` | Show the last Telegram update status. |
| `/reset [name\|all]` | Reset one prompt (or all prompts) to factory defaults. |
| `/update_prompts` | Refresh prompts from source defaults. |
| `/factory_reset` | Wipe local data and restore factory defaults. |
| `/notifications_enable` | Enable cron notifications for this chat. |
| `/notifications_disable` | Disable cron notifications for this chat. |
| `/status` | Show chat permission and notification status. |
| `/models` | Show active provider/model, configured providers, and fallback chain. |
| `/models list [provider] [filter]` | List tool-capable models (supports filter text, e.g. `free`). |
| `/models switch <provider> [model]` | Switch primary provider/model and persist to `config.yaml`. |
| `/models add <provider> ...` | Add/update provider config (API key/base URL/model), persisted to `config.yaml`. |
| `/models fallback list` | Show fallback provider chain. |
| `/models fallback add <provider> [model]` | Add fallback provider (with optional model override), persisted. |
| `/models fallback remove <provider>` | Remove fallback provider from chain, persisted. |
| `/models fallback swap` | Swap primary provider with first fallback provider. |
| `/models reset` | Reset runtime provider to primary provider (used on next request). |
| `/add_mcp_server` | Add an MCP server from JSON config. |
| `/list_mcp_servers` | List configured MCP servers. |
| `/remove_mcp_server <id>` | Remove an MCP server by id. |
| `/mcp_status` | Show MCP connection/tool status. |

## Discord Commands

- Slash command: `/cancel` (stops current generation).
- Most interaction is plain chat messages in allowed channels.

## Channel Permissions

Each channel has one permission level:

| Level | Description |
|-------|-------------|
| `ignore` | Bot does not respond. |
| `read_only` | Bot responds with safe tools only (no destructive actions). |
| `full` | Bot can use the full toolset. |

Default registration behavior:

- Telegram channels are auto-registered as `full`.
- Discord channels are auto-registered as `read_only`.
