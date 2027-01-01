import { readFileSync } from "node:fs";
import { createRunCodeTool } from "../../src/tools/run-code.tool.js";
import { describe, it, expect, vi, afterEach } from "vitest";
import type { ToolSet } from "ai";
import { z } from "zod";
import { convertMcpToolToAiSdk, convertMcpResultToModelOutput, formatMcpTransportFailure } from "../../src/services/mcp.service.js";
import { VariableStore, wrapToolSetWithVariables, MAX_VARIABLE_BYTES } from "../../src/utils/variable-store.js";

function wrapMcp(text: string, withImage = false, name = "mcp.searxng.searxng_web_search") {
  const store = new VariableStore();
  const original = {
    inputSchema: z.object({}),
    execute: async () => ({ content: [{ type: "text", text }] }),
    toModelOutput: () => ({ type: "content" as const, value: [
      { type: "text", text },
      ...(withImage ? [{ type: "file", data: { type: "data", data: "ZmFrZQ==" }, mediaType: "image/png" }] : []),
    ] }),
  };
  const tool = wrapToolSetWithVariables({ [name]: original } as unknown as ToolSet, () => store)[name];
  const convert = (input = {}) => tool.toModelOutput!({ input, output: { content: [{ type: "text", text }] } } as never) as { type: string; value: Array<{type: string; text?: string }> };
  return { store, convert };
}

describe("MCP results share the blackboard, without losing images", () => {
  it("stores JSON search results as structured data with a valid JS variable name", () => {
    const source = JSON.stringify({ results: Array.from({ length: 120 }, (_, i) => ({ title: `result ${i}`, url: `https://example.com/${i}` })) });
    const { store, convert } = wrapMcp(source);
    const output = convert();
    const stub = JSON.parse(output.value[0].text!);
    expect(stub.variable).toMatch(/^mcp_searxng_searxng_web_search_\d+$/);
    expect(stub.type).toBe("array");
    expect(store.get(stub.variable)).toHaveLength(120);
    expect(JSON.stringify(output).length).toBeLessThan(2700);
  });

  it("keeps image parts while shrinking large text", () => {
    const { store, convert } = wrapMcp("article text ".repeat(4000), true);
    const output = convert();
    expect(output.value.map(p => p.type)).toEqual(["text", "file"]);
    expect(JSON.parse(output.value[0].text!).variable).toBe(store.names()[0]);
  });

  it("preserves short MCP messages", () => {
    const { convert, store } = wrapMcp("small response");
    expect(convert().value[0].text).toBe("small response");
    expect(store.names()).toEqual([]);
  });

  it("stores multi-MiB results, but never inlines results exceeding memory limits", () => {
    const medium = wrapMcp("x".repeat(2 * 1024 * 1024));
    const stub = JSON.parse(medium.convert().value[0].text!);
    expect(medium.store.get(stub.variable)).toHaveLength(2 * 1024 * 1024);
    const huge = wrapMcp("x".repeat(MAX_VARIABLE_BYTES + 1));
    const output = huge.convert();
    expect(JSON.parse(output.value[0].text!)).toMatchObject({ error: "result_too_large" });
    expect(JSON.stringify(output).length).toBeLessThan(2500);
  });
});


describe("MCP structuredContent deduplication", () => {
  it("does not send the same JSON payload twice", () => {
    const data = { results: [{ title: "Title", url: "https://example.com" }] };
    const converted = convertMcpResultToModelOutput({
      content: [{ type: "text", text: JSON.stringify({ results: [{ url: "https://example.com", title: "Title" }] }) }],
      structuredContent: data,
    }) as { type: string; value: Array<{type: string; text: string}> };
    expect(converted.value).toHaveLength(1);
    expect(JSON.parse(converted.value[0].text)).toEqual(data);
  });

  it("keeps unique supplementary structured content", () => {
    const converted = convertMcpResultToModelOutput({
      content: [{ type: "text", text: "Human-readable warning" }],
      structuredContent: { result: 5 },
    }) as { value: unknown[] };
    expect(converted.value).toHaveLength(2);
  });
});


describe("MCP tool failures keep unambiguous result status", () => {
  it("marks isError results as failed, including otherwise plausible text", () => {
    const converted = convertMcpResultToModelOutput({
      isError: true, content: [{ type: "text", text: "Error executing tool browser_open" }],
    }) as { value: Array<{ type: string; text: string }> };
    expect(converted.value[0].text).toContain("MCP_TOOL_FAILED");
    expect(converted.value[1].text).toContain("Error executing tool browser_open");
  });

  it("does not swallow errors that have no content array", () => {
    const converted = convertMcpResultToModelOutput({ isError: true, structuredContent: { error: "closed" } }) as { value: Array<{ text: string }> };
    expect(converted.value[0].text).toContain("MCP_TOOL_FAILED");
    expect(converted.value[0].text).toContain("closed");
  });

  it.each([
    "navigated to https://example.com/ (HTTP 403)",
    "Article about a browser showing Navigated to https://example.com/ (HTTP 500)",
  ])("preserves navigation text without interpreting it as an MCP error: %s", text => {
    const converted = convertMcpResultToModelOutput({
      content: [{ type: "text", text }], structuredContent: { result: text },
    });
    expect(converted.value).toEqual([{ type: "text", text }]);
  });

  it("avoids duplicating plain text repeated in structuredContent.result", () => {
    const converted = convertMcpResultToModelOutput({
      content: [{ type: "text", text: "the browser is closed" }],
      structuredContent: { result: "the browser is closed" },
    }) as { value: Array<{ text: string }> };
    expect(converted.value).toHaveLength(1);
  });

  it("distinguishes unknown outcome from transport timeout", () => {
    expect(formatMcpTransportFailure("MCP error -32001: Request timed out"))
      .toContain("Outcome unknown");
    expect(formatMcpTransportFailure("ECONNREFUSED"))
      .toContain("MCP_CONNECTION_ERROR");
    expect(formatMcpTransportFailure("Session not found"))
      .toBe("MCP tool error: Session not found");
  });
});

describe("source page limits", () => {
  const page = (text: string) => wrapMcp(text, false, "mcp.searxng.web_url_read");
  it("shows compact table rows with context and keeps the original page intact", () => {
    const raw = ["x".repeat(5000), "# Local hours", "| hour | low | high |", "|:--|--:|--|",
      "|   0   |  42  |  |", "|  1  |  12  | " + "x".repeat(150) + " |"].join("\n");
    const { convert, store } = page(raw);
    const stub = JSON.parse(convert({}).value[0].text!);
    expect(stub.tablePreview.rows).toBe("# Local hours\nhour|low|high\n0|42|\n1|12|…");
    expect(store.get(stub.variable)).toBe(raw);
    expect(stub.readNextWith.arguments.offset).toBe(stub.preview.length);
  });
  it("omits malformed rows and limits the preview to complete rows", () => {
    const raw = "| A | B |\n|---|---|\n" + "| a | b |\n".repeat(5000) + "| incomplete |";
    const stub = JSON.parse(page(raw).convert({}).value[0].text!);
    expect(stub.tablePreview.rows.length).toBeLessThanOrEqual(12000);
    expect(stub.tablePreview.rows).toMatch(/^A\|B(\na\|b)+$/);
    expect(JSON.parse(page("x".repeat(5000) + "\n| one | two |").convert({}).value[0].text!).tablePreview).toBeUndefined();
  });
  it("separates saved preview offsets from source offsets", () => {
    const { convert, store } = page("a".repeat(4000));
    const { value } = convert({ maxLength: 4000, startChar: 2000 });
    const stub = JSON.parse(value[0].text!);
    expect(stub.note).toContain(`Showing ${stub.preview.length} of 4000 saved characters`);
    expect(stub.readNextWith.arguments.offset).toBe(stub.preview.length);
    expect(value[1].text).toContain("startChar=6000");
    expect(store.get(stub.variable)).toBe("a".repeat(4000));
  });
  it("marks possible continuation even inline, unless the limit did not apply", () => {
    const { convert } = page("a".repeat(2000));
    expect(convert({ maxLength: 2000 }).value[1].text).toContain("may continue");
    expect(convert({ maxLength: 2001 }).value).toHaveLength(1);
    expect(convert({ maxLength: 2000, readHeadings: true }).value).toHaveLength(1);
    expect(convert({}).value).toHaveLength(1);
  });
  it("resumes before a URL reaching the page boundary", () => {
    const text = "News https://news.example/partial";
    const { value } = page(text).convert({ maxLength: text.length, startChar: 80 });
    expect(value[0].text).toBe("News ");
    expect(value[1].text).toContain("startChar=85");
    expect(value[1].text).toContain("Increase maxLength");
  });
});

describe("SearXNG search previews", () => {
  it.each([2, 14])("shows all %i titles and intact URLs, including warnings, and stores the original snippets", count => {
    const links = Array.from({ length: count }, (_v, i) => "https://example.org/" + i + "?a=2&b=3");
    const text = [
      "Note: engines were not validated.",
      "Suggestions: another query",
      "---",
      ...links.map((url, i) => "Title: Page " + i + "\nDescription: " + "snippet ".repeat(45) +
        "\nURL: " + url + "\nPublished Date: 2026-10-12"),
      "⚠️ Some search engines were unavailable: engine (timeout). Results may be incomplete.",
      "_Cached result_",
    ].join("\n\n");
    const { convert, store } = wrapMcp(text);
    const preview = JSON.parse(convert().value[0].text!);
    expect(preview.results).toEqual(links.map((url, i) => ({ title: "Page " + i, url, date: "2026-10-12" })));
    expect(preview.warnings).toHaveLength(3);
    expect(preview.warnings[1]).toContain("timeout");
    expect(preview.note).toContain("not been opened");
    expect(store.get(preview.variable)).toBe(text);
  });

  it("keeps unavailable engines visible in structured responses", () => {
    const data = { results: [{ title: "One", url: "https://example.org/", content: "details" }],
      unresponsive_engines: [["engine", "timeout"]] };
    const { convert, store } = wrapMcp(JSON.stringify(data));
    const preview = JSON.parse(convert().value[0].text!);
    expect(preview.warnings[0].unresponsive_engines).toEqual(data.unresponsive_engines);
    expect(store.get(preview.variable)).toEqual(data);
  });

  it("does not mistake a long MCP error for a successful search", async () => {
    const store = new VariableStore();
    const name = "mcp.searxng.searxng_web_search";
    const output = { isError: true, content: [{ type: "text", text: "Title: failed\nDescription: " + "details ".repeat(1000) }] };
    const wrapped = wrapToolSetWithVariables({ [name]: {
      inputSchema: z.object({}), execute: async () => output,
      toModelOutput: () => convertMcpResultToModelOutput(output),
    } } as ToolSet, () => store)[name];
    const visible = await wrapped.toModelOutput!({ input: {}, output } as never);
    expect(visible).toMatchObject({ value: [{ text: expect.stringMatching(/^MCP_TOOL_FAILED/) }] });
    expect(JSON.stringify(visible).length).toBeLessThan(2000);
    expect(store.names()).toEqual([]);
  });
});

describe("public X post reading", () => {
  const url = "https://x.com/Example/status/123";
  const post = {
    url, author_name: "Example", html: '<blockquote class="twitter-tweet"><p>Red &amp; green<br>Blue</p>' +
      '— Example (@Example) <a href="' + url + '?ref_src=foo">June 8, 2026</a></blockquote>',
  };
  const fallback = { content: [{ type: "text" as const, text: "ordinary page" }] };
  const callTool = vi.fn(async () => fallback);
  const reader = convertMcpToolToAiSdk({ callTool }, { name: "web_url_read", inputSchema: { type: "object" } }, "searxng");
  const read = async (input: Record<string, unknown>) => {
    const output = await reader.execute!({ url, ...input }, { toolCallId: "read", messages: [] });
    return (output as typeof fallback).content[0].text;
  };
  afterEach(() => {
    vi.unstubAllGlobals();
    callTool.mockClear();
  });

  it("sends only the public path and returns attributed, paginated text with caveats", async () => {
    const request = vi.fn(async () => Response.json(post));
    vi.stubGlobal("fetch", request);
    const text = await read({ url: "https://twitter.com/Example/status/123?s=20#section" });
    expect(request).toHaveBeenCalledWith(
      new URL("https://publish.x.com/oembed?url=" + encodeURIComponent(url) + "&omit_script=1"),
      expect.objectContaining({ credentials: "omit", redirect: "error" }));
    expect(text).toContain("Example (@Example) · June 8, 2026");
    expect(text).toContain(url);
    expect(text).toMatch(/Red & green\s+Blue/);
    expect(text).toContain("may be truncated");
    expect(await read({ startChar: 5, maxLength: 60 })).toBe(text.slice(5, 65));
    expect(await read({ startChar: text.length })).toBe("");
    expect(callTool).not.toHaveBeenCalled();
  });

  it("uses the original reader on missing text, a different post, HTTP and network errors", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(Response.json({ ...post, html: "<a>widget</a>" }))
      .mockResolvedValueOnce(Response.json({ ...post, url: url + "4" }))
      .mockResolvedValueOnce(new Response("", { status: 404 }))
      .mockRejectedValueOnce(new Error("network error"));
    vi.stubGlobal("fetch", request);
    for (let i = 0; i < 4; i++) expect(await read({})).toBe("ordinary page");
    expect(callTool).toHaveBeenCalledTimes(4);
  });

  it.each([{ url: "https://x.com/i/lists/123" }, { url: "https://x.com/Example" },
    { url: "https://other.example/x.com/Example/status/123" }, { url: url + "/photo/1" },
    { section: "more" }, { paragraphRange: "1-3" }, { readHeadings: true }])(
    "leaves unsupported requests with the original reader", async input => {
      const request = vi.fn();
      vi.stubGlobal("fetch", request);
      expect(await read(input)).toBe("ordinary page");
      expect(request).not.toHaveBeenCalled();
      expect(callTool).toHaveBeenCalledWith({ name: "web_url_read", arguments: { url, ...input } });
    });
});

it("runs the bundled X timeline example on a captured JSON page", async () => {
  const posts = Array.from({ length: 14 }, (_, i) => ({
    id: String(100 + i), url: "https://x.com/Example/status/" + (100 + i),
    author: { screen_name: "Example" }, created_at: "2026-01-01T10:00:00Z",
    text: "Public test post " + i + " text".repeat(90),
  }));
  const cursor = "cursor-" + "x".repeat(320);
  const page = { code: 200, results: posts, cursor: { bottom: cursor } };
  const raw = "```json\n" + JSON.stringify(page, null, 2) + "\n```";
  const { store, convert } = wrapMcp(raw, false, "mcp.searxng.web_url_read");
  const visible = convert({ url: "https://api.fxtwitter.com/2/profile/Example/statuses?count=5", maxLength: 180000 });
  const stub = JSON.parse(visible.value[0].text!);
  expect(store.get(stub.variable)).toBe(raw);
  const skill = readFileSync("skills/x-research/SKILL.md", "utf8");
  const code = [...skill.matchAll(/```js\n([\s\S]*?)\n```/g)].find(match => match[1].includes("mcp_searxng_web_url_read_1"))![1]
    .replace("mcp_searxng_web_url_read_1", stub.variable);
  const result = await createRunCodeTool(() => store).execute!(
    { code }, { toolCallId: "x-timeline", messages: [] },
  );
  expect(result).toMatchObject({ ok: true, count: posts.length, type: "array" });
  if (!("variable" in result)) throw new Error("Missing saved posts");
  expect(store.get(result.variable as string)).toEqual(posts.map(p => ({
    id: p.id, url: p.url, author: p.author.screen_name, date: p.created_at, text: p.text,
  })));
  expect("display" in result && result.display).toContain(cursor);
});

it("runs the bundled X list example over a full captured RSS batch", async () => {
  const store = new VariableStore();
  const items = Array.from({ length: 99 }, (_, i) => ({
    link: "https://nitter.example/Example/status/" + (100 + i),
    pubDate: new Date(Date.UTC(2026, 0, 1, 10, i)).toUTCString(),
    dc_creator: "Example",
    contentMarkdown: "Public test post " + i + " text".repeat(90),
  }));
  const stub = store.maybeCapture("fetch_rss", { items, totalItems: items.length, mode: "latest" }, true) as { variable: string };
  const skill = readFileSync("skills/x-research/SKILL.md", "utf8");
  const code = [...skill.matchAll(/```js\n([\s\S]*?)\n```/g)].find(match => match[1].includes("fetch_rss_1"))![1]
    .replace("fetch_rss_1", stub.variable);
  const result = await createRunCodeTool(() => store).execute!(
    { code }, { toolCallId: "x-list", messages: [] },
  );
  expect(result).toMatchObject({ ok: true, count: items.length, type: "array" });
  if (!("variable" in result)) throw new Error("Missing saved posts");
  expect(store.get(result.variable as string)).toEqual(items.map((item, i) => ({
    id: String(100 + i), link: item.link, date: item.pubDate, author: item.dc_creator, text: item.contentMarkdown,
  })));
  expect("display" in result && result.display).toContain("2026-01-01T10:00:00.000Z");
  expect("display" in result && result.display).toContain("2026-01-01T11:38:00.000Z");
});
