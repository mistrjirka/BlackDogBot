# <img src="../src/web/logo.svg" alt="" width="32" height="32" align="absmiddle"> Web chat

BlackDogBot v0.3.0 adds mobile web chat to the existing bot service. The owner uses BlackDogBot's agent and configured tools. A second, optional guest can talk to the model without tools. Both use the same model service and can compete for inference time.

## Enable web chat

On a fresh installation, accept the web chat prompt. On an existing installation, [upgrade](upgrade.md) first. Use the new release directory for these commands. On guarded installations this is normally `~/.blackdogbot/deploy/current`. Change the data path if your upgrade plan shows another directory.

```sh
python3 scripts/web-chat.py --data-dir "$HOME/.blackdogbot"
systemctl --user restart blackdogbot.service
```

Wait for ongoing tasks to finish before restarting. The setup command creates `web-chat.json` without rewriting your model settings, sessions or MCP registry. Running it with the same settings is safe.

## Sign in and find your password

1. On the server, sign in as the Linux account running the bot.
2. Start the service and run `cat ~/.blackdogbot/web/password` to see the initial owner password. The bot generates it the first time web chat starts.
3. Open [web chat](http://127.0.0.1:7011/) and paste the password. No username is required.
4. Open **☰ → Chats** to resume a conversation. Use **+ New** to start another. A dot marks the active conversation.
5. Use **☰ → Sign out** on shared devices. A restart ends all logins.

If the password file is missing, check the selected data directory, `systemctl --user status blackdogbot.service` and `journalctl --user -u blackdogbot.service -n 40`. Never post passwords or paste them into a bot conversation.

## Add a guest

From the same release directory, run the following as the bot account.

```sh
python3 scripts/web-chat.py --enable-guest
systemctl --user restart blackdogbot.service
cat ~/.blackdogbot/web/guest/password
```

Share only the guest password over a private channel. The guest uses the same URL. Repeating setup preserves the password. The header identifies the account. Use separate browser profiles for simultaneous logins.

| Feature | Owner | Guest |
| --- | --- | --- |
| Saved web chats | Owner history | Guest history |
| Streamed model output and thinking when available | Yes | Yes |
| Stop own generation | Yes | Yes |
| Host commands, browser, files, MCP and steering | Full bot permissions | Disabled |
| Context display | Estimate until agent compaction | Remaining model window when reported |

Guest chats use a separate folder. The guest cannot read owner history through the web API. The Linux service account and anyone with full host access can read both folders. The guest has no automatic agent compaction. Start a new guest chat before reaching the model window. There is one guest account. A replacement guest inherits that account's history unless you archive it.

## Download files

Ask the owner agent to send a file. Select its download card in the conversation. The `send_file` tool accepts files up to 25 MiB from the workspace or uploads directory. It saves a private snapshot under `web/attachments/` so downloads survive reloads and later edits. Guest accounts cannot download owner files. The snapshots remain on disk until removed.

## Schedule a recurring check

Describe the source, frequency, local start time and which changes deserve an alert. The bot writes self-contained instructions and selects the tools needed for the work. Each job has its own history of checks and deliveries. It cannot see the conversation where you created it. You can ask for alerts only on a match, a report every run, or private checks without messages. Use a distinct name per monitor and edit an existing schedule to change its frequency. Notifications go to configured notification channels. Web chat does not receive scheduled notifications.

## Change or reset a password

Sign in with the password for the account you want to update. Open **☰ → Change password**, enter the current password and confirm a new one of 5 to 256 characters. Saving keeps this login active and signs out other sessions for this account. The two accounts must use different passwords.

After a change the file contains a salted password hash beginning with `scrypt-v1:`. It cannot show the chosen password. Keep the file private. If you downgrade to a release predating custom passwords, reset both password files first.

To recover a forgotten password, stop the service and move the relevant password file to a private backup. Restart to regenerate the owner password. For a guest, run the guest setup command before restarting to generate a new password. Leave the guest password absent to disable guest access.

## Follow a run

The status line reports model activity, tool preparation and execution time. Expand a tool to see arguments and a result preview. Tool output arrives when the tool returns. The command's terminal output is not streamed line by line. Browser screenshots appear when supported. Automatic browser fallback can still encounter site restrictions.

On OpenAI-compatible Qwen4 endpoints supporting the Qwen4 chat template, choose Off, Low, High or Extra high before sending. High is the default. Thinking and tool calls appear in one chronological timeline. Select a tool to inspect its input and result. The timeline collapses after the answer. Open **Activity** to review it. The bot saves that output with the transcript. The context estimate updates at model steps. The agent can compact earlier when it needs space for a response.

## Network and storage

Keep this HTTP service on loopback or an encrypted private VPN. Do not expose it directly to the internet. For remote use, run `ssh -L 7011:127.0.0.1:7011 user@server` on your computer and use the local URL. Alternatively pass `--host` with the server's VPN IPv4 address during setup and open that exact address and port.

To change the address, edit `web-chat.json` and restart. Remove that file and restart to disable web chat. Explicit WEB_CHAT_HOST and WEB_CHAT_PORT settings take precedence. The Brain Interface listens on loopback when web chat is enabled.

Back up the data directory privately. Web transcripts, tool previews, passwords and screenshots live under `web/`. Owner agent context lives under `sessions/`. Stopping a task cannot undo completed actions.
