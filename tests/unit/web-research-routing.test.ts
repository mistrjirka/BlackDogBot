import { describe, expect, it } from "vitest";
import { conciseToolDescriptions } from "../../src/agent/tool-descriptions.js";
import { buildWebResearchRoutingInstruction, buildScheduledToolGuidance } from "../../src/agent/web-research-routing.js";

describe("web research tool routing", () => {
  const all = [
    "mcp.searxng.searxng_web_search", "mcp.searxng.web_url_read",
    "mcp.scrapling.browser_fetch_once", "mcp.scrapling.browser_open",
    "mcp.scrapling.browser_screenshot", "mcp.playwright.browser_navigate", "list_skills", "load_skill",
  ];

  it("routes search, extraction, browser escalation in that order", () => {
    const route = buildWebResearchRoutingInstruction(all);
    expect(route.indexOf("1. DISCOVER")).toBeLessThan(route.indexOf("2. READ"));
    expect(route.indexOf("2. READ")).toBeLessThan(route.indexOf("3. ESCALATE"));
    expect(route).toContain("mcp.searxng.searxng_web_search");
    expect(route).toContain("mcp.scrapling.browser_fetch_once");
    expect(route).toContain("mcp.playwright");
    expect(route).toContain("Also search when requested");
    expect(route).toContain("HTTP 200 alone");
    expect(route).toContain("plain text or Markdown rather than HTML/DOM");
  });

  it("loads general research guidance when useful, without a mandatory verification checklist", () => {
    const route = buildWebResearchRoutingInstruction(all);
    expect(route).toContain("load web-research");
    expect(route).toContain("directly if listed in the ready catalog");
    expect(route).toContain("skip it for a trivial lookup");
    expect(route).not.toContain("verify_claim_evidence");
    expect(route).not.toContain("PS4");
  });

  it("keeps screenshot instructions tied to connected tools", () => {
    const route = buildWebResearchRoutingInstruction(all);
    expect(route).toContain("mcp.scrapling.browser_screenshot");
    expect(route).toContain("actual inline PNG image");
    expect(route).not.toContain("close_session");
  });

  it("does not advertise unavailable capabilities", () => {
    const route = buildWebResearchRoutingInstruction(["mcp.searxng.searxng_web_search"]);
    expect(route).toContain("mcp.searxng.searxng_web_search");
    expect(route).not.toContain("mcp.scrapling");
    expect(route).not.toContain("mcp.playwright");
    expect(route).toContain("could not be verified");
  });

  it("uses connected scraper without search or Playwright", () => {
    const route = buildWebResearchRoutingInstruction(["mcp.scrapling.browser_fetch_once"]);
    expect(route).toContain("mcp.scrapling.browser_fetch_once");
    expect(route).toContain("Use supplied URLs directly");
    expect(route).not.toContain("mcp.searxng");
  });

  it("uses a persistent stealth browser without repeatedly retrying challenges", () => {
    const route = buildWebResearchRoutingInstruction([
      "mcp.searxng.searxng_web_search", "mcp.searxng.web_url_read",
      "mcp.stealth.browser_open", "mcp.stealth.browser_navigate",
      "mcp.stealth.browser_read_text", "mcp.stealth.browser_take_screenshot",
    ]);
    expect(route).toContain("mcp.stealth.browser_open");
    expect(route).toContain("browser_read_text");
    expect(route).not.toContain("browser_close");
    expect(route).toContain("bot challenge");
    expect(route).not.toContain("mcp.scrapling");
  });

  it("works without connected web tools", () => {
    const route = buildWebResearchRoutingInstruction([]);
    expect(route).not.toContain("run_cmd");
    expect(buildWebResearchRoutingInstruction(["run_cmd"])).toContain("last resort");
    expect(route).not.toContain("mcp.searxng.");
    expect(route).not.toContain("mcp.scrapling.");
    expect(route).not.toContain("mcp.playwright.");
  });
});

describe("recommendations for the effective tool catalog", () => {
  const scheduled = [
    "mcp.searxng.searxng_web_search", "mcp.searxng.web_url_read",
    "mcp.stealth.browser_open", "mcp.stealth.browser_navigate", "mcp.stealth.browser_read_text",
    "send_message", "inspect_variable", "run_code", "verify_claim_evidence",
  ];

  it("uses only the scheduled names and keeps the original schema and executor", () => {
    const execute = async () => ({ success: true });
    const inputSchema = {} as never;
    const raw = {
      "mcp.stealth.browser_open": { description: "Use browser_close", inputSchema, execute },
      "mcp.stealth.browser_read_text": { description: "Try browser_read_html or browser_snapshot", inputSchema, execute },
    };
    const catalog = conciseToolDescriptions(raw);
    const route = buildScheduledToolGuidance(scheduled);
    const text = route + JSON.stringify(catalog);
    expect(text).not.toMatch(/browser_(close|read_html|snapshot)|list_skills|load_skill|run_cmd/);
    const names = route.match(/mcp\.\w+\.\w+/g);
    expect(names).toEqual(scheduled.slice(0, 5));
    expect(route).toContain("exact URL");
    expect(route).toContain("inspect_variable");
    expect(buildScheduledToolGuidance([...scheduled].reverse())).toBe(route);
    expect(Object.keys(catalog)).toEqual(Object.keys(raw));
    expect(catalog["mcp.stealth.browser_open"].execute).toBe(execute);
    expect(catalog["mcp.stealth.browser_open"].inputSchema).toBe(inputSchema);
    expect(raw["mcp.stealth.browser_read_text"].description).toContain("browser_snapshot");
  });

  it("updates advice for narrower or wider catalogs without assuming a browser session", () => {
    expect(buildScheduledToolGuidance(["run_code", "inspect_variable"])).toBe("");
    expect(buildScheduledToolGuidance(["mcp.stealth.browser_read_text"])).not.toContain("browser_open");
    const route = buildScheduledToolGuidance([...scheduled, "mcp.stealth.browser_close", "mcp.stealth.browser_read_html"]);
    expect(route).toContain("mcp.stealth.browser_close");
    expect(route).toContain("mcp.stealth.browser_read_html");
    expect(route).not.toContain("browser_snapshot");
  });

  it("keeps the legacy schedule alias callable by its actual name", () => {
    const route = buildScheduledToolGuidance(["searxng"]);
    expect(route).toContain("with searxng");
    expect(route).not.toMatch(/mcp\.|load_skill|run_cmd|browser_open/);
  });
});

it("recommends scheduled skills only when the task can list and load them", () => {
  expect(buildScheduledToolGuidance(["list_skills"])).toBe("");
  const route = buildScheduledToolGuidance(["list_skills", "load_skill"]);
  expect(route).toContain("call `list_skills`");
  expect(route).toContain("call `load_skill` directly with the exact ready name");
  expect(route).not.toContain("get_skill_file");
  expect(buildScheduledToolGuidance(["list_skills", "load_skill", "get_skill_file"])).toContain("get_skill_file");
});

it("exposes the public X timeline fallback to existing web readers without granting skill tools", () => {
  const reader = "mcp.searxng.web_url_read";
  const route = buildScheduledToolGuidance([reader]);
  expect(route).toContain("https://api.fxtwitter.com/2/profile/HANDLE/statuses?count=5");
  expect(route).toContain("incomplete coverage");
  expect(route).not.toContain("follow x-research");
  expect(buildScheduledToolGuidance([reader, "list_skills", "load_skill"])).toContain("follow x-research");
  expect(buildScheduledToolGuidance(["mcp.searxng.searxng_web_search"])).not.toContain("api.fxtwitter.com");
});

it("recommends the tested list feed only when RSS reading is in the task's tools", () => {
  const route = buildScheduledToolGuidance(["fetch_rss", "mcp.searxng.web_url_read"]);
  expect(route).toContain("https://nitter.mizuki.st/i/lists/LIST_ID/rss");
  expect(route).toContain("mode=latest");
  expect(route).toContain("freshness");
  expect(buildScheduledToolGuidance(["mcp.searxng.web_url_read"])).not.toContain("nitter.mizuki.st");
});
