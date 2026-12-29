import { describe, it, expect } from "vitest";
import type { ToolSet } from "ai";
import { z } from "zod";
import { convertMcpResultToModelOutput, formatMcpTransportFailure } from "../../src/services/mcp.service.js";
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

  it("distinguishes failed HTTP retrieval from successful navigation", () => {
    const converted = convertMcpResultToModelOutput({
      content: [{ type: "text", text: "navigated to https://example.com/ (HTTP 403)" }],
      structuredContent: { result: "navigated to https://example.com/ (HTTP 403)" },
    }) as { value: Array<{ text: string }> };
    expect(converted.value).toHaveLength(2); // warning + original, no duplicate structuredContent
    expect(converted.value[0].text).toContain("PAGE_HTTP_ERROR");
    expect(converted.value[1].text).toContain("HTTP 403");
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
