# Changelog

## v0.5.12

- Automatic checkpoints on supported llama.cpp servers keep the chat's reasoning settings by default. This lets the server reuse cached prompt tokens. Set `ai.compactionThinking: false` to opt out.
- Telegram shows compaction progress in the existing status message every 30 seconds. When available, it shows the percentage read, cached tokens and processing speed, then indicates when the model is writing the summary.
- Tool steps and timed updates share a single progress edit. Intermediate edits are at least five seconds apart. BDB skips overlapping edits and pauses progress updates when Telegram asks it to wait.

## v0.5.11

- After a crash or power loss, BDB can reclaim a local runtime lock once it confirms the owner process is gone. It preserves live, foreign, corrupt and migration locks for inspection.
- The systemd user service stops on unresolved lock errors (exit 78). For other failures it allows five starts in 120 seconds. A rollback gives the previous release a fresh start budget.
- Telegram HTML formatting now uses `parse5`. Clean installs no longer download JSR archives whose checksums changed. Frozen dependency checks remain enabled.

**Upgrading an existing service:** Use this release's `blackdogbot-upgrade.py` to install the restart policy. Older Telegram updaters do not install the new systemd settings. If a previous download failed, check the saved plan first. See the [upgrade and recovery instructions](https://github.com/mistrjirka/BlackDogBot/blob/v0.5.11/docs/upgrade.md#startup-after-a-crash).

## v0.5.10

- Full-access chats can find and reuse relevant scheduled tasks for one-off requests, even after `/clear`. Task search now matches multiple words in natural questions.
- In the Telegram owner's private chat, BDB can remember preferences, working methods and lessons from failed tools. Learning is on by default for new conversations and new messages in existing chats. It does not import old history.
- After a successful reply, BDB can send short excerpts and tool names to the configured model for one background review. New work cancels the review. BDB stores learned notes locally.
- Use `/memory` to inspect notes, `/memory forget ID` to remove one, `/memory clear` to delete all notes or `/memory off` to pause learning and recall. Clearing chat history with `/clear` keeps notes and schedules.
- Scheduled tasks can carry a private method or pitfall into later runs, including after silent checks.

## v0.5.9

- Stop Telegram polling when shutdown starts. Late messages can no longer start a job that leaves a permanent “Working…” status during an update.
- Show the latest scheduled step and tool in the existing Telegram progress message when a chat runs a task.
- Speed up token counting with WebAssembly and reuse the encoder across requests.
- Show compact Markdown tables and nearby context from long web pages. The original source stays available for verification. Set `BLACKDOGBOT_TABLE_PREVIEW_CHARS` to 0 to disable the extra preview.
- Guide scheduled research to use relevant evidence and change approach when repeated excerpts add no information. These instructions add no execution limits.

## v0.5.7

- Refresh five JSR package checksums and two archive URLs for clean installs. Package versions are unchanged.

- Guide the assistant to use `ssh_run` for the first remote host check and follow-up commands, `ssh_edit` for edits and `ssh_copy` for transfers. The local shell description now directs SSH work to these tools.
- Keep scheduling tests valid across year changes.

## v0.5.5

- Cancelling a chat keeps completed tool calls and results in history and marks the task as stopped. The next turn can check what changed without automatically resuming.
- The bundled `ssh` skill covers remote commands, Docker, file edits and transfers. `ssh_run` sends scripts directly, `ssh_edit` previews exact replacements, and `ssh_copy` copies files and folders between local and remote hosts. OpenSSH uses the bot account's normal keys and configuration. Password prompts require an explicit request and an operator-configured `SSH_ASKPASS` helper.
- Chat, scheduled and delegated agents see ready skill names and short descriptions. They load instructions on demand. Scheduled tasks can still select skills to load before each run.
- Editing a scheduled task's instructions or description resets its history. Timing changes alone keep history.
- Guarded upgrades also check the system journal when the user journal is volatile.

## v0.5.4

- Select ready skills on a scheduled task to load their current instructions before every run. The selected skills appear in task details and can be changed or cleared without changing the schedule. Loading skills remains read-only and does not add work permissions.
- Prefer RSS latest mode for repeatable monitoring. Explain that unseen mode marks all fetched IDs as seen before the agent reviews them or sends an alert, including entries outside the requested item limit.
- Add a tested X list parsing example that extracts post IDs, dates, authors and text from a full RSS batch, and reports the time coverage.

## v0.5.3

- Add the bundled x-research skill for reading public X posts, account timelines and lists without signing in. Use public list RSS feeds where available, verify post dates and links, and fall back to individual posts or topic search when coverage is incomplete.
- Give all scheduled agents, including existing schedules, read-only access to ready skill instructions and reference files. Loading a skill does not grant additional work tools, file-write access or shell access.
- Align scheduled-task authoring and web research guidance with automatic skill access. Public X feeds can be stale or unavailable, so report coverage gaps rather than treating an incomplete scan as a complete check.

## v0.5.2

- Change watchers now start with the latest private checkpoint and complete sent reports, newest first. They share the default 10,000-token history budget. Older reports drop out whole and remain available through `get_run_history`.
- Remove the 2,000-character cutoff from delivered reports in `get_run_history`. Large results keep the full text in a variable for `inspect_variable` or `run_code`.
- Set `scheduler.historyTokenizerPort` to an optional local llama.cpp port to check the history budget with the model's tokenizer. If that service is unavailable, the scheduler uses the UTF-8 byte count for that run. Without this setting it uses the built-in estimate.

## v0.5.1

- Separate the last private checkpoint from confirmed deliveries. Change watchers can look up sent alerts without loading old Telegram messages into the starting prompt.
- Let the scheduled agent decide when a change merits an alert. Remove the text matching and review step so genuine recurrences can reuse wording.
- Move fresh research and fallback choices into the scheduled prompt. Remove the mandatory source list and checks that inferred success from page text.
- Give the loop reviewer the saved task instructions even after a workflow reminder or a retry.

## v0.5.0

- Configure `telegram.ownerId` for management commands. Owners can check stable releases with `/update`, confirm the exact commit privately and follow progress with `/update_status`. The update waits for an idle service and uses guarded activation.
- Read individual public X posts through oEmbed without signing in. Search depends on public indexing. Full list feeds remain unavailable without credentials.
- Show titles, complete links and engine warnings together for typical SearXNG results. Preserve tool parameter descriptions and limits. Remind scheduled researchers to check underlying reports without imposing a fixed format or read count.
- Ask the watcher to review a copied alert or private run reference once before delivery. A genuine recurrence can still use the same wording.
- Keep recent checkpoints and delivered changes in context. Record Telegram delivery by destination and reconcile queued retries. Long tool errors and missing sections no longer count as successful reads.
- Prevent reminders more than 24 days away from firing immediately. Validate the build before reusing a release candidate.

## v0.4.1

- Let scheduled tasks write free-form Markdown in `finish_task.message`. The agent chooses the layout and describes source quality. The bot no longer enforces a fixed item format or filters links.
- Keep web links intact across saved previews, inspection pages and printed output. Show where to continue reading a saved result or fetch the next section of a page.
- Retain short page reads for quote checks. Label shortened arguments and result previews in Telegram progress updates.
- Show the effective delivery policy in scheduled task details. Preserve a private record when required sources fail without treating the check as complete.
- Give change alerts examples that separate new information from private notes. The model still decides what changed and can repeat earlier details.

## v0.4.0

- Give each scheduled task a private history across runs. Existing tasks import earlier notifications so monitors can compare new findings with what you already received.
- Separate scheduled reports, alerts and silent checks. Tasks that require a fresh observation must get a successful result before they can finish.
- Show recurring web alerts as linked items. Mark search snippets and indirect claims, and omit links that did not appear during the current check.
- Render headings, lists, quotes and tables with Telegram rich messages. Show a short reason and local time when a scheduled check fails or gets skipped.
- Detect repeated tool results across longer loops and keep completed work when the agent needs to change approach.
- Add optional stable release notifications for subscribed private Telegram chats.

## v0.3.3

- Simulate Docker updates during activation tests. Running the upgrade checks no longer triggers real container updates or their Telegram notifications. The 180-second limit for the Python suite is unchanged.

## v0.3.2

- Preserve MCP tool choices declared with `anyOf`. Browser tools now show the model which browser names are valid and reject invalid values before calling the browser.

## v0.3.1

- Download owner chat attachments up to 25 MiB. Files stay available after reloads. Guest accounts cannot access them.
- Show outgoing messages immediately and combine thinking and tool progress in a single timeline. Fix missing icons, narrow layouts and the dashboard schedule display.
- Let both web accounts change passwords. Existing passwords still work. Use a long, unique password even though the minimum is five characters.
- Guide recurring monitors through the scheduler. Require the fields the scheduler validates and prevent duplicate recurring names in chat, ignoring case and whitespace. Existing schedules stay unchanged.
- See the [web chat guide](https://github.com/mistrjirka/BlackDogBot/blob/v0.3.1/docs/web-chat.md) for downloads, password recovery and notifications.

## v0.3.0

- Add optional web chat with owner and guest passwords, separate chat histories, sign-out and mobile controls. Guests use the model without tools.
- Stream model text, thinking and tool arguments. Show elapsed time, results, errors, browser screenshots and estimated context remaining. Add four Qwen4 thinking levels.
- Keep existing MCP settings and serialize automatic browser fallbacks to avoid competing navigations. Mark failed code calls correctly.
- Accept legacy empty local endpoint keys, quote model settings in YAML, recognize older service launch paths and protect existing installation directories.
- Existing installations keep web chat disabled until explicitly enabled. See the [web chat guide](https://github.com/mistrjirka/BlackDogBot/blob/v0.3.0/docs/web-chat.md) for password and upgrade instructions.

## v0.2.0

### Upgrades and data preservation

- Add one standalone upgrade command for guarded installations and supported older user services. It resolves an exact Git revision, prepares and tests the candidate, refreshes the independent supervisor, and records recovery state.
- Add an explicit administrator handoff for supported system services that run as a non-root user. The old system service must be stopped and masked before the user service can start. Custom privileged service layouts require review.
- Convert supported legacy scheduled-task formats through journaled migrations. Preserve original sources, record imports, and prevent deleted tasks from being imported again.
- Create and verify a complete persistent-data snapshot before application activation. Restore snapshots only into a new directory. Automatic failure recovery changes only unchanged migration-owned files.
- Move legacy knowledge databases into the selected data root through a separate recoverable transaction. Detect populated conflicting stores, verify copied bytes, retain the original source, and preserve the original configuration for rollback.
- Default new knowledge databases to an absolute path under the selected data root.
- Hold message polling, task execution, outbox delivery, MCP startup, and Brain commands until the supervisor accepts the candidate. Validate Telegram credentials without consuming queued updates.
- Stop for explicit recovery after a failure following acceptance. Do not automatically roll back data after the new bot may have produced external effects.
- Add optional backup cleanup. Keep three verified snapshots by default, every snapshot newer than 14 days, and recovery backups for current or unresolved deployments. Cleanup is explicit and cannot run during a guarded deployment.

### Installation and releases

- Publish stable version tags only after Linux CI passes on Node 22, 24, and 26.
- Attach a commit-pinned fresh installer, a standalone upgrade script, a release manifest, and SHA-256 checksums.
- Support full commit IDs as well as tags and branches in the bootstrapper. Fresh installations select the latest published stable version by default.
- Refuse to overwrite existing installations. Use the upgrade command for existing data.
- Keep credentials out of test fixtures and test model caches. Validate historical migrations, interrupted upgrades, service conversion, snapshot retention, and release retries.

### Telegram

- Send table-bearing responses through Telegram rich messages with native Markdown tables.
- Fall back to readable per-row HTML only when Telegram explicitly rejects rich messages. Preserve network and rate-limit errors for normal outbox retries.

### Requirements and limits

Linux, Python 3.9+, Node.js 22.13.0+, the declared pnpm version, and a working user systemd manager are required for the managed installation. Container updates are optional and the upgrade entry point skips them by default.

Supported historical data formats are migrated automatically. Unknown formats, conflicting populated stores, modified recovery files, and unsupported privileged service layouts stop with a recovery plan. Originals and snapshots remain available.
