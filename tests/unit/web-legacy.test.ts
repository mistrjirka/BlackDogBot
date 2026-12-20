import { it, expect, vi } from "vitest";
import { configSchema } from "../../src/shared/schemas/config.schemas.js";
import { webRun, webTools } from "../../src/web/events.js";
import type { ToolSet } from "ai";

it.each([null, undefined, "", "actual-key"])(
  "accepts legacy optional endpoint key %s",
  (apiKey) => {
    const parsed = configSchema.parse({
      ai: {
        provider: "openai-compatible",
        openaiCompatible: {
          baseUrl: "http://localhost:8094/v1",
          model: "local",
          apiKey,
        },
      },
    });
    expect(parsed.ai.openaiCompatible?.apiKey).toBe(apiKey || "local");
  },
);

it("falls back once to the configured browser and keeps its screenshot out of model text", async () => {
  const sequence: string[] = [];
  const mock = (name: string, output: unknown) => ({
    execute: async () => {
      sequence.push(name);
      return output;
    },
  });
  const tools = webTools({
    "mcp.searxng.web_url_read": mock("fetch", { isError: true }),
    "mcp.stealth.browser_open": mock("open", {}),
    "mcp.stealth.browser_navigate": mock("navigate", {}),
    "mcp.stealth.browser_take_screenshot": mock("shot", {
      content: [{ type: "image", data: "abc" }],
    }),
    "mcp.stealth.browser_read_text": mock("read", { content: "hello" }),
  } as unknown as ToolSet);
  const report = vi.fn();
  const result = await webRun.run(report, () =>
    tools["mcp.searxng.web_url_read"].execute!(
      { url: "https://example.com" },
      { toolCallId: "one", messages: [], context: undefined },
    ),
  );
  expect(result).toEqual({ content: "hello" });
  expect(sequence).toEqual(["fetch", "open", "navigate", "shot", "read"]);
  expect(report).toHaveBeenCalledWith("image", "abc");
});

it("serializes parallel reader fallbacks and uses distinct named browsers", async () => {
  const names: string[] = [];
  let active = 0,
    peak = 0;
  const tools = webTools({
    "mcp.searxng.web_url_read": { execute: async () => ({ isError: true }) },
    "mcp.stealth.browser_open": {
      execute: async ({ browser }: { browser: string }) => {
        names.push(browser);
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        return {};
      },
    },
    "mcp.stealth.browser_navigate": { execute: async () => ({}) },
    "mcp.stealth.browser_close": {
      execute: async () => {
        active--;
        return {};
      },
    },
  } as unknown as ToolSet);
  await webRun.run(vi.fn(), () =>
    Promise.all(
      ["a", "b"].map((key) =>
        tools["mcp.searxng.web_url_read"].execute!(
          { url: "https://example.com/" + key },
          { messages: [], context: undefined, toolCallId: key },
        ),
      ),
    ),
  );
  expect(peak).toBe(1);
  expect(new Set(names).size).toBe(2);
  expect(active).toBe(0);
});

it("reports tool argument deltas and separates thinking from text", async () => {
  const { webStream, qwenThinking } = await import("../../src/web/events.js");
  const report = vi.fn(),
    emit = webStream(report);
  emit({ type: "reasoning-delta", text: "sample" });
  emit({ type: "tool-input-start", toolName: "read", id: "a" });
  emit({ type: "tool-input-delta", id: "a", delta: "{" });
  expect(report).toHaveBeenCalledWith("thinking", "sample");
  expect(report).toHaveBeenCalledWith("argument", "{", "a");
  const body = {};
  expect(qwenThinking(body, "off")).toBe(true);
  expect(body).toMatchObject({
    chat_template_kwargs: { enable_thinking: false, reasoning_effort: "off" },
  });
  expect(qwenThinking({}, "unsupported")).toBe(false);
});
