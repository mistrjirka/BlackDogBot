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

For llama.cpp endpoints with reasoning support, omit `ai.compactionThinking` to keep the chat's reasoning settings and request a plain-text summary. Changing the thinking instruction near the start of the prompt can invalidate the whole cached prefix. Set `ai.compactionThinking: false` to disable thinking during summaries even if this costs cache reuse. Keeping the same settings does not guarantee a cache hit if the server evicted the chat.

Telegram uses its existing 30-second progress edit during compaction. When the server supplies counters, the edit shows prompt completion, cached tokens and the processing rate for new tokens. During generation it shows “writing summary”. Tool steps share the same progress message. BDB spaces intermediate edits at least five seconds apart, skips overlapping edits and pauses progress updates for Telegram's `retry_after` interval.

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

Each scheduled task keeps a private history. The starting prompt uses one shared budget of `historyTokens` (default 10,000 estimated tokens). Change watchers get the latest private checkpoint, unresolved gaps, delivery status and as many complete delivered reports as fit, newest first. The scheduler drops older reports whole. If the latest report does not fit, its ID lets the agent retrieve it. Set `historyTokens` to zero to skip automatic history. The current run uses the normal model context and compaction settings.

For a local llama.cpp model, set `scheduler.historyTokenizerPort` to the model server port to check the selected history with its own tokenizer. The scheduler calls `/tokenize` on IPv4 loopback only. If that call fails, it counts UTF-8 bytes conservatively for that run. Without this setting it uses the built-in estimate.

Use `get_run_history` with `deliveredOnly=true` to retrieve up to five complete messages per page. Set `before` to `nextBefore` for older reports, or specify `runId` for one message. Large results use the usual variable store. Read them with `inspect_variable` or `run_code`. Other history lookups give access to private notes and recorded steps. Explicit lookups work even when automatic history is disabled.

For monitoring and research, the prompt tells the agent to gather fresh evidence on each run, check the content and try another permitted method if a source is unavailable. The agent chooses its tools within the saved instructions and decides whether the evidence is sufficient. There is no mandatory first tool or text test for successful reads. Older schedules can keep their existing tool lists. The obsolete `requireAnyResultFrom` field is ignored.

When a scheduled MCP tool is offline, the agent can use other tools already granted to the task. It should keep the last complete scan boundary and record gaps privately, or describe them in a required report. The scheduler records the agent’s decision and does not independently verify coverage.

The agent calls `finish_task` with a private `summary`, a `notify` decision and the user-facing Markdown in `message`. The scheduler saves each destination's receipt separately and checks queued Telegram retries when it next opens the history. Only confirmed dispatches appear in the delivery list.

For conditional alerts (`on_match`) with `messageDedupEnabled`, the agent decides whether a development is new. It saves current facts and the coverage boundary in `summary` even on silent checks. If history has been cleared, the scheduler can supply the last successful run time as a reference. It does not replay old alerts or compare the wording of a draft. The same wording can describe a new event. For reports and reminders, `every_run` still requires a message.

Repeated tool calls can trigger a separate, tool-free review by the same model. It receives the saved task and recent actions. A single step repeated three times or a sequence of two to four steps repeated twice can qualify. Calls must match in tool and arguments. Results must be identical or, for longer results, have at least 90% word overlap after timestamp normalization. Similarity alone cannot block a call. The reviewer can advise a different approach twice before a third `stuck` verdict on the same cycle stops the run. This check operates within a run and never compares outgoing alerts across runs.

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
