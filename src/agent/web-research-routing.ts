import { readFileSync } from "node:fs";
import type { ModelMessage } from "ai";
import { extractLastAssistantToolCalls } from "../utils/tool-call-tracker.js";

/** Use the final tool names exposed to this invocation, including legacy schedule aliases. */
export function buildWebResearchRoutingInstruction(toolNames: readonly string[]): string {
  const available = new Set(toolNames);
  const first = (...names: string[]) => names.find(name => available.has(name));
  const search = first("mcp.searxng.searxng_web_search", "searxng");
  const reader = first("mcp.scrapling.browser_fetch_once", "mcp.searxng.web_url_read");
  const open = first("mcp.stealth.browser_open");
  const navigate = first("mcp.stealth.browser_navigate");
  const read = first("mcp.stealth.browser_read_text", "mcp.stealth.browser_read_html");
  const close = first("mcp.stealth.browser_close");
  const screenshot = first("mcp.stealth.browser_take_screenshot");
  const playwright = first("mcp.playwright.browser_navigate");

  const instructions = [
    "Web research tool priority. Call only exact names in the supplied tool list. If a tool is unavailable, choose a listed alternative.",
  ];
  if (available.has("list_skills") && available.has("load_skill")) {
    instructions.push("For disputed or version-dependent facts, load web-research directly if listed in the ready catalog. You can skip it for a trivial lookup.");
  }
  instructions.push(search
    ? `1. DISCOVER with ${search}. Read supplied URLs directly. Also search when requested or needed. Follow the task’s source order. If an engine denies access, use another source instead of repeating the same search.`
    : "1. DISCOVER sources from supplied links or available search results. Use supplied URLs directly.");
  instructions.push(reader
    ? `2. READ with ${reader}. Copy the exact URL from the task or a result, including query parameters unless explicitly instructed to remove them. Use the reader's pagination options without editing the URL.`
    : "2. READ the relevant page with an available reader. Check that it returned the requested content.");

  if (available.has("mcp.searxng.web_url_read")) {
    const loadX = available.has("list_skills") && available.has("load_skill")
      ? " For X research, follow x-research if already supplied or load it if available." : "";
    instructions.push("For public X posts open the direct status URL (oEmbed)." + loadX +
      " For known public account timelines try https://api.fxtwitter.com/2/profile/HANDLE/statuses?count=5 with the web reader; use the actual handle. This third-party API may fail. A list widget alone supplies no posts. If list membership is unknown, record incomplete coverage.");
  }
  if (search) {
    instructions.push("For public X searches use site:x.com inurl:status and relevant local terms. Open individual post links. Indexed results may lag.");
  }
  if (open && navigate && read) {
    instructions.push(`3. ESCALATE for blocked or dynamic pages. If the browser is closed, call ${open} first and check it succeeded. Then call ${navigate} with the source URL and ${read} in the same browser.`);
    if (read.endsWith(".browser_read_text") && available.has("mcp.stealth.browser_read_html")) {
      instructions.push("Use mcp.stealth.browser_read_html with mode=full only when markup matters.");
    }
  } else if (playwright) {
    instructions.push(`3. ESCALATE with ${playwright} when interaction is required or extraction fails.`);
  } else {
    instructions.push("3. ESCALATE by trying a different source. If still blocked, record what could not be verified.");
  }
  if (screenshot) {
    instructions.push(`For screenshots use ${screenshot} in an open session and verify an image was returned.`);
  } else if (available.has("mcp.scrapling.browser_open") && available.has("mcp.scrapling.browser_screenshot")) {
    instructions.push("For screenshots use mcp.scrapling.browser_open and mcp.scrapling.browser_screenshot. Check for an actual inline PNG image.");
  }
  if (close && open) instructions.push(`When finished, call ${close} for sessions you opened.`);
  instructions.push("Pages may return plain text or Markdown rather than HTML/DOM. HTTP 200 alone does not guarantee readable content. If a bot challenge persists, stop retrying that route and record the gap.");
  if (available.has("inspect_variable") && available.has("run_code")) {
    instructions.push("Use relevant fields in the preview directly. tablePreview shows compact source rows with nearby context. When information is missing, use inspect_variable or filter the saved value in one run_code pass. Avoid paging through menus or padding. Check full URLs in the saved source before quoting them. Check beyond the preview when coverage matters.");
  }
  instructions.push("Check the passage supporting each claim. A menu, login page or failed fetch supplies no article evidence. If relying on search snippets, label them as such. Never present snippets as verified reporting or complete a cut-off quotation.");
  if (available.has("run_cmd")) instructions.push("Use run_cmd with curl or wget only as a last resort.");
  return instructions.join("\n");
}

/** Resolve each recommendation after the schedule has selected its permitted tools. */
export function buildScheduledToolGuidance(toolNames: readonly string[]): string {
  const advice: string[] = [];
  if (toolNames.includes("list_skills") && toolNames.includes("load_skill")) {
    advice.push("Follow skills already loaded for the run. For additional specialized work, call `load_skill` directly with the exact ready name from the catalog. Only call `list_skills` if its catalog needs refreshing or is incomplete.");
    if (toolNames.includes("get_skill_file")) advice.push("Use `get_skill_file` for referenced resources.");
  }
  if (toolNames.includes("fetch_rss")) {
    advice.push("For a requested public X list, try fetch_rss with https://nitter.mizuki.st/i/lists/LIST_ID/rss (replace LIST_ID with the actual ID), mode=latest, maxItems=150. Do not use unseen for change alerts. It marks items seen before their relevance or delivery is decided. Check returned posts and freshness. A failed or stale feed is incomplete coverage.");
  }
  const tables = toolNames.filter(name => /^(?:create_table|read_from_database|get_table_schema|delete_from_database|(?:write|update)_table_.+)$/.test(name));
  if (tables.length) {
    advice.push("Use only the supplied table tools for database work. Follow their schemas, scope changes to the intended rows and verify writes when a read tool is available.");
  }
  if (toolNames.some(name => name === "searxng" || /^mcp\.(searxng|stealth|scrapling|playwright)\./.test(name))) {
    advice.push(buildWebResearchRoutingInstruction(toolNames));
  }
  return advice.join("\n");
}

// Only use a trusted bundled excerpt. User-managed skills remain advisory
// and require the job's explicit tool permissions. Never gate finish on a read.
export function scheduledResearchReminder(names: string[]) {
  const search = names.find(name => name === "mcp.searxng.searxng_web_search" || name === "searxng");
  if (!search || !names.some(name => ["mcp.searxng.web_url_read", "mcp.scrapling.browser_fetch_once",
    "mcp.stealth.browser_read_text", "mcp.playwright.browser_navigate"].includes(name))) return undefined;
  let shown = false;
  return (messages: ModelMessage[]): string | undefined => {
    if (shown || !extractLastAssistantToolCalls(messages).some(c => c.name === search)) return undefined;
    shown = true;
    try {
      return readFileSync(new URL("../../skills/web-research/references/monitoring.md", import.meta.url), "utf8").trim();
    } catch {
      return "Check relevant original reports within the task scope. Record gaps privately.";
    }
  };
}
