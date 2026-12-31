import type { ToolSet } from "ai";

/** Concise, reviewed top-level tool descriptions. Parameter schemas and execution
 * are left unchanged; use no runtime/task-dependent transformations here. */
const DESCRIPTIONS: Readonly<Record<string, string>> = {
  add_once: "Create a one-time reminder/task. Supply exact local date and time, self-contained instructions, permitted tools, and notification choice.",
  add_interval: "Create a recurring task. Supply interval, day-start offset, timezone, self-contained instructions, permitted tools, and notification choice.",
  edit_once: "Modify a one-time task's non-instruction fields. Call get_timed first. Changing the description clears run history. Use edit_instructions for its instructions.",
  edit_interval: "Modify a recurring task's non-instruction fields. Call get_timed first. Changing the description clears run history. Use edit_instructions for its instructions.",
  edit_instructions: "First inspect with get_timed and consult the scheduled-tasks skill. Replace the full instructions, preserving unrelated requirements. This clears run history.",
  run_cmd: "Run commands in fresh local shells. Prefer SSH tools for remote hosts when available; background mode returns handleId for input/status/output/stop. Shell cannot read blackboard variables. Pipeline exit status may mask failures: use set -o pipefail.",
  run_cmd_input: "Write input or a special controlKey to a background PTY handle. Provide exactly one; control keys add no newline. Terminal echo is not proof of consumption.",
  write_file: "Overwrite or create a UTF-8 file. Existing files must first be read with read_file. Relative paths resolve in ~/.blackdogbot/workspace/.",
  append_file: "Append text or create file without requiring prior read. Relative paths resolve in ~/.blackdogbot/workspace/.",
  edit_file: "Replace exact text in a file; replaces first match unless replaceAll=true. Relative paths resolve in ~/.blackdogbot/workspace/.",
  read_file: "Read a UTF-8 file. Relative paths resolve in ~/.blackdogbot/workspace/; absolute paths allowed.",
  get_cmd_status: "Return current status of background command by handleId.",
  get_cmd_output: "Read cumulative PTY output. Earlier output may repeat; stdout includes merged terminal streams.",
  wait_for_cmd: "Wait for completion or input on handleId; timeoutMs limits waiting only, not execution.",
  stop_cmd: "Stop a background process by handleId with SIGTERM/SIGINT/SIGKILL; cleanup and output may remain available.",
  run_timed: "Run a saved scheduled task immediately; optionally notify its user.",
  // Kept short; input schema carries exact configurable limits.
  verify_claim_evidence: "Compare claims to exact passages of saved retrieved sources. Flags missing quotations and possible scope mismatches, retains actual source URL when tracked. Matching a quote DOES NOT prove entailment, permanence, or compatibility; if untracked, it is not a verified citation. Returns an evidence ledger.",
  run_code: "Analyze saved variables with synchronous JS; print() has one combined output budget (default 3000 chars), not a 1000-char per-print limit. Optional maxOutputChars requests up to 16000. Response output reports produced/shown/omitted counts; truncated prints are saved as fullOutputVariable (or outputPrefixVariable beyond 64000 chars). Follow nextWith via inspect_variable instead of rerunning. Print concise keyword matches. Treat visible browser text as plain text. For /regex/g use matchAll to obtain capture groups. Return data to store a new variable. No network/shell.",
  send_file: "Deliver a downloadable attachment to this chat from workspace or uploads (25 MiB max). After creating a requested file call send_file and check sent=true. A local path or read-back does not deliver it.",
  "mcp.searxng.web_url_read": "Retrieve and extract text from a URL using SearXNG. Copy the full URL from a source. For articles omit maxLength initially. If a preview is menus, inspect the saved text for the headline or later paragraphs before fetching another page. section means heading text, not an HTML id. If blocked, try another source or an available browser.",
  "mcp.searxng.searxng_web_search": "Search the web through SearXNG. Results are leads. Open relevant originals, then inspect the passage supporting each claim.",
  "mcp.stealth.browser_read_html": "Read page content with mode=form/text/full. IMPORTANT: mode=text returns PLAIN PROSE WITHOUT HTML TAGS; mode=form retains a form-oriented reduced structure; mode=full returns reduced HTML markup for parsing tags or tables. Output is complete, NOT paginated: NO offset/start/limit arguments. Long results are saved to a blackboard variable: use inspect_variable or run_code to read further, NEVER repeat this tool to fetch a next chunk.",
  "mcp.stealth.browser_open": "Open a browser before first navigation. Reopening an active browser discards its current page. Use the same browser for navigation and reading. Only open a separate support session if you can close it afterward.",
  "mcp.stealth.browser_navigate": "Navigate an open browser to the exact URL supplied by the user or a source. Wait for successful navigation before reading.",
  "mcp.stealth.browser_read_text": "Read visible text from the current page. Optionally narrow it with selector. This returns plain text without markup. Read long results from the saved variable instead of fetching the page again.",
  "mcp.scrapling.browser_actions": "Interact with a persistent Scrapling browser session using browser actions.",
};

/** Stable at agent creation time; does not alter parameter contracts. */
export function conciseToolDescriptions(tools: ToolSet): ToolSet {
  const mapped: ToolSet = {};
  for (const [name, def] of Object.entries(tools)) {
    const cloned = { ...def } as typeof def;
    if (DESCRIPTIONS[name]) cloned.description = DESCRIPTIONS[name];
    mapped[name] = cloned;
  }
  return mapped;
}

/** Stable serialized order across MCP reconnects, independent of insertion order. */
export function canonicalToolCatalog(tools: ToolSet): ToolSet {
  const sorted: ToolSet = {};
  for (const [name, def] of Object.entries(tools).sort(([a], [b]) => a.localeCompare(b, "en"))) sorted[name] = def;
  return sorted;
}