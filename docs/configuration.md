# BlackDogBot Configuration Guide

## Main Config File

Primary configuration path:

- `~/.blackdogbot/config.yaml`

## AI Providers

### OpenRouter

```yaml
ai:
  provider: openrouter
  generationTimeoutMs: 600000  # 10 min floor for all generation paths (default: 600000, min: 600000)
  openrouter:
    apiKey: sk-or-v1-xxx
    model: anthropic/claude-sonnet-4
    rateLimits:
      rpm: 60
      tpm: 100000
```

### OpenAI-Compatible

```yaml
ai:
  provider: openai-compatible
  generationTimeoutMs: 600000  # 10 min floor, min 600000
  openaiCompatible:
    baseUrl: http://localhost:11434/v1
    apiKey: ollama
    model: llama3
    contextWindow: 8192
    rateLimits:
      rpm: 120
      tpm: 200000
```

### LM Studio

```yaml
ai:
  provider: lm-studio
  generationTimeoutMs: 600000  # 10 min floor, min 600000
  lmStudio:
    baseUrl: http://localhost:1234/v1
    apiKey: lm-studio
    model: models/YourModelName
    contextWindow: 8192
    rateLimits:
      rpm: 120
      tpm: 200000
```

## Context Compaction

Compaction is controlled by a single number: the fraction of the model context window that triggers a checkpoint summary. The default is `0.90` (90%).

```yaml
ai:
  provider: openai-compatible
  compactionThreshold: 0.90        # 50%-94%; single trigger knob
  disableThinkingOnStructuredOutput: true  # llama.cpp: enable_thinking=false for JSON schema calls
```

At the trigger, the agent keeps the current tool call and its result, summarizes the older prefix with the same system prompt and tool set (so the provider can reuse the prompt cache), and continues from the summary plus the preserved tool state. If the summary call fails, the run errors out rather than silently truncating history.

## Tool Output Limits

These are environment-configurable and are also surfaced in the tool descriptions/system context:

```bash
BLACKDOGBOT_CAPTURE_THRESHOLD_CHARS=4000        # larger results become stored variables
BLACKDOGBOT_RUN_CODE_DEFAULT_OUTPUT_CHARS=3000 # default model-visible printed chars; per-call override available
BLACKDOGBOT_RUN_CODE_MAX_OUTPUT_CHARS=16000    # maximum per-call maxOutputChars (hard max 16000)
BLACKDOGBOT_PREVIEW_MAX_CHARS=1200              # stub preview size
BLACKDOGBOT_INSPECT_VARIABLE_MAX_CHARS=24000    # max chars per inspect_variable call
BLACKDOGBOT_INSPECT_VARIABLE_DEFAULT_CHARS=4000 # default inspect_variable slice
BLACKDOGBOT_READ_DB_DEFAULT_LIMIT=20            # default read_from_database rows (max 50)
BLACKDOGBOT_MAIN_AGENT_MAX_STEPS=300
BLACKDOGBOT_CRON_AGENT_MAX_STEPS=300
```

## Messaging Platforms

### Telegram

```yaml
telegram:
  botToken: "123456789:ABCdefGHIjklMNOpqrsTUVwxyz"
  allowedUsers: ["123456789"]
```

### Discord

```yaml
discord:
  botToken: "MTk4NjIyNDgzNDc..."
  allowedGuilds: ["123456789"]
```

## Embeddings

### Local embeddings

```yaml
knowledge:
  embeddingProvider: local
  embeddingModelPath: onnx-community/Qwen3-Embedding-0.6B-ONNX
  embeddingDevice: auto
  embeddingDtype: q8
```

### OpenRouter embeddings

```yaml
knowledge:
  embeddingProvider: openrouter
  embeddingOpenRouterModel: nvidia/llama-nemotron-embed-vl-1b-v2:free
```

## Scheduler

```yaml
scheduler:
  enabled: true
  timezone: Europe/Prague
  historyTokens: 10000
```

For chat scheduling, the main agent uses the [scheduled task guide](../skills/scheduled-tasks/SKILL.md) when drafting or replacing instructions. The chat tool `schedule_create` takes `kind` and `delivery`. Choose `daily` with local `hour`, `minute` and `timezone` for one run a day. BDB stores it as an interval of 24 hours, so use `kind=interval` when editing its schedule. Use `once` for a specific date and `interval` for other recurring checks.

Choose `on_match` for alerts, `every_run` for reports and reminders, or `silent` for private work. Select only the tools needed to do the work. Chat tools handle delivery permissions and history automatically. Check the effective policy with `get_timed`. Editing the work tools preserves delivery unless you explicitly change it with `schedule_edit`.

Each scheduled task has a private chat. At activation the scheduler loads previous findings as data in the current request. Change alerts keep the latest checkpoint, earlier delivered text, relevant failures and outstanding deliveries within the estimated `historyTokens` budget. Other tasks can also use older silent results. Set it to zero to skip automatic loading. The active run uses the normal model window and chat compaction settings. Old tool results stay out of the prompt until requested through `get_run_history`.

For a watcher, set `requireAnyResultFrom` to an array of read tools from its `tools` list, for example `["mcp.searxng.searxng_web_search"]`. Chat scheduling includes explicitly requested read-only web tools from this field automatically. Other capabilities must be listed separately. Choose tools that can run first without setup. The first step requests one or more of these tools. A notification requires a fresh, non-error result. When all required reads fail, the agent can still save a private gap summary. The check fails and its history entry is marked `incomplete`. It cannot replace the last completed run. The agent judges whether the returned content supports a claim. A menu or snippet cannot establish what an article says. Omit the field or use `[]` for reminders and tasks without this requirement.

Every scheduled task uses the same three `finish_task` fields. The private `summary` stays in task history. With `notify=true`, the agent supplies the complete Markdown in `message` and the channel renders it. With `notify=false`, the task stays silent. The saved task format is unchanged. Conditional alerts use `notifyUser: false` with `finish_task` in the task tools. Reports use `notifyUser: true`. For conditional alerts with `messageDedupEnabled`, the agent compares each change with actual prior deliveries. BlackDogBot records a receipt per destination. Queued and partial notifications stay separate from sent messages. The next history read reconciles Telegram retries. Older private summaries remain accessible through `get_run_history`. For a change alert that repeats an entire delivery or copies its first 160 characters, the agent gets one opportunity to review the draft. A genuine recurrence can still use identical wording. Formatting examples are advisory. BDB does not rewrite the alert or classify its claims. These rules also apply to one-time jobs. Older `send_message` permissions map to conditional alerts.

Before scheduling jobs, BlackDogBot imports historical messages from task JSON and the old LanceDB cron-messages table. Original data remains available for rollback. The import is transactional per task. Past silent runs cannot be reconstructed if they were never saved. The journal under `timed-history/` contains summaries, dispatch status and tool traces. Treat it as private data. It persists across restarts without automatic pruning. The budget limits model input, not disk usage. A manual `run_timed` preview reads history without adding a run. Other tools in a preview can still have side effects.

## Skills

```yaml
skills:
  directories:
    - ~/.blackdogbot/skills
  autoSetup: true
  autoSetupNotify: true
  installTimeout: 300000
  allowedInstallKinds:
    - brew
    - node
    - go
    - uv
  skipOsCheck: false
```

## Logging

```yaml
logging:
  level: info
```

## Optional Services

SearXNG and Scrapling are configured as MCP servers in `~/.blackdogbot/mcp-servers.json`, not as built-in HTTP tools. SearXNG uses a user-local stdio MCP adapter (pinned `mcp-searxng@2.10.0`) with `SEARXNG_URL` pointing to the existing container. The installer creates the absolute command path automatically; replace `YOUR_USER` for a manual config:

```json
{
  "searxng": {
    "command": "/home/YOUR_USER/.local/share/blackdogbot/mcp/searxng/node_modules/.bin/mcp-searxng",
    "args": [],
    "env": { "SEARXNG_URL": "http://127.0.0.1:18731" },
    "strictOutputSchema": false,
    "allowedTools": ["searxng_web_search", "searxng_search_suggestions", "searxng_instance_info", "web_url_read"]
  }
}
```

This is one entry inside `mcpServers`, not the entire configuration. A legacy `services.searxngUrl` field, if present, no longer controls web search. Existing cron tasks named `searxng` are resolved dynamically to the MCP search tool.

Scrapling is configured as an authenticated HTTP MCP server, available at http://127.0.0.1:18733/mcp. It uses the bearer token from the private scrapling.env file and is pinned to an immutable image digest. Its MCP registry entry uses transport http, strictOutputSchema false and a narrow browser tool allowlist. See docs/guarded-container-update.md for canary-based updates and automatic rollback.

## Data Paths

Persistent runtime data lives in `~/.blackdogbot/`:

```text
~/.blackdogbot/
|- config.yaml
|- channels.yaml
|- mcp-servers.json
|- known-telegram-chats.json
|- brain-interface.token
 |- prompts/
 |  \- prompt-fragments/
 |- cron/
 |- knowledge/lancedb/
 |- skills/
 |- logs/
|- workspace/
|- databases/
|- rss-state/
|- model-profiles/
|- sessions/
\- models/
```
