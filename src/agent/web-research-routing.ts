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
    instructions.push("For disputed or version-dependent facts, use list_skills and load_skill to load web-research if available. You can skip it for a trivial lookup.");
  }
  instructions.push(search
    ? `1. DISCOVER with ${search}. If given a URL, skip search. If an engine denies access, use another source instead of repeating the same search.`
    : "1. DISCOVER sources from supplied links or available search results. When a URL is already supplied, skip searching.");
  instructions.push(reader
    ? `2. READ with ${reader}. Copy the exact URL from the task or a result, including the full query string. Use the reader's pagination options without editing the URL.`
    : "2. READ the relevant page with an available reader. Check that it returned the requested content.");

  if (open && navigate && read) {
    instructions.push(`3. ESCALATE for blocked or dynamic pages. If the browser is closed, call ${open} first and check it succeeded. Then call ${navigate} with the source URL and ${read} in the same browser.`);
    if (read.endsWith(".browser_read_text") && available.has("mcp.stealth.browser_read_html")) {
      instructions.push("Use mcp.stealth.browser_read_html with mode=full only when markup matters.");
    }
  } else if (playwright) {
    instructions.push(`3. ESCALATE with ${playwright} when interaction is required or extraction fails.`);
  } else {
    instructions.push("3. ESCALATE by trying a different source. If still blocked, report what could not be verified.");
  }
  if (screenshot) {
    instructions.push(`For screenshots use ${screenshot} in an open session and verify an image was returned.`);
  } else if (available.has("mcp.scrapling.browser_open") && available.has("mcp.scrapling.browser_screenshot")) {
    instructions.push("For screenshots use mcp.scrapling.browser_open and mcp.scrapling.browser_screenshot. Check for an actual inline PNG image.");
  }
  if (close && open) instructions.push(`When finished, call ${close} for sessions you opened.`);
  instructions.push("Pages may return plain text or Markdown rather than HTML/DOM. HTTP 200 alone does not guarantee readable content. If a bot challenge persists, stop retrying that route and report any remaining gaps.");
  if (available.has("inspect_variable") && available.has("run_code")) {
    instructions.push("Use inspect_variable or run_code to search saved text first. Extract entire records or lines to keep URLs intact. A saved result covers only the requested part of a page.");
  }
  if (available.has("run_cmd")) instructions.push("Use run_cmd with curl or wget only as a last resort.");
  return instructions.join("\n");
}

/** Resolve each recommendation after the schedule has selected its permitted tools. */
export function buildScheduledToolGuidance(toolNames: readonly string[]): string {
  const advice: string[] = [];
  if (toolNames.includes("list_skills") && toolNames.includes("load_skill")) {
    advice.push("When specialized instructions may help, call `list_skills`, then call `load_skill` with an exact returned name.");
    if (toolNames.includes("get_skill_file")) advice.push("Use `get_skill_file` for referenced resources.");
  }
  if (toolNames.some(name => name === "searxng" || /^mcp\.(searxng|stealth|scrapling|playwright)\./.test(name))) {
    advice.push(buildWebResearchRoutingInstruction(toolNames));
  }
  return advice.join("\n");
}
