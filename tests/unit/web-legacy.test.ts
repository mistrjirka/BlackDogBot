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
