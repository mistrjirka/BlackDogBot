# Web chat

This optional, single-owner interface runs inside BlackDogBot. It uses the same MainAgent, model, tools and MCP registry as the other channels. It grants the signed-in owner full tool permissions on the bot account. Keep it on loopback or an encrypted private VPN. The server speaks HTTP. Do not expose it directly to the internet.

## New installations

Accept the web chat prompt in the installer to listen on 127.0.0.1 port 7011. The default is off. Telegram and Discord are optional. Start the bot before reading the access key.

## Existing installations

Use the [upgrade procedure](upgrade.md) to install a revision containing this feature. Run these commands from that revision as the bot account. Use the data directory printed by the upgrade plan, especially on older systems using .betterclaw.

```sh
python3 scripts/web-chat.py --data-dir "$HOME/.blackdogbot"
systemctl --user restart blackdogbot.service
cat "$HOME/.blackdogbot/web/password"
```

Open [local chat](http://127.0.0.1:7011/) and paste the key. From a different machine, forward the port with `ssh -L 7011:127.0.0.1:7011 user@server` and use the same local URL. For a VPN, pass `--host` with the server's private IPv4 address when enabling chat. Open that exact address and port. Restart only after active tasks finish.

The setup command adds web-chat.json and leaves config.yaml, chat history and mcp-servers.json alone. Repeating the same command is safe. To change the bind address or port, edit web-chat.json and restart. Remove that file and restart to disable web chat. Explicit WEB_CHAT_HOST and WEB_CHAT_PORT service settings take precedence. The Brain Interface listens on loopback when web chat is enabled.

## Operation

- The bot generates web/password at startup. Keep the key private. To rotate it, stop the bot, move the password file outside the data directory and start the bot. Browser logins expire on restart.
- Web transcripts, tool previews and screenshots are stored under web/. Agent context uses the existing sessions directory. Include both in private backups. Web history starts separately from messaging channels.
- The web interface runs one task at a time. Send another instruction with Steer or cancel generation with Stop. Cancellation cannot undo actions already executed.
- Use the existing SearXNG and browser MCP entries. If a reader fails, the web adapter can retry with the configured stealth browser or standard Playwright. A site can still refuse access. The browser belongs to one owner. Separate chat histories are not a browser security boundary.
- A task can contain sensitive text, page images or terminal output. Anyone with the key has the same tools as the owner. Never share the key or screenshots of private results.
