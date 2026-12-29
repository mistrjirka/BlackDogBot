import { describe, expect, it } from "vitest";
import { generateText, Output } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { CHECKPOINT_SCHEMA } from "../../src/utils/checkpoint-compaction.js";

describe("checkpoint validation", () => {
  const valid = { goal: "g", currentState: "s", completed: [], remaining: [], blockers: [],
    doNotRepeat: [], artifacts: [], visualContext: "", nextStep: "n" };
  it("accepts wrapped instances in the SDK without advertising a wrapped schema", async () => {
    const model = new MockLanguageModelV4({ doGenerate: async opts => {
      expect(opts.responseFormat).toMatchObject({ type: "json", schema: { properties: { goal: { type: "string" } } } });
      return { content: [{ type: "text", text: JSON.stringify({ type: "object", properties: valid }) }],
        finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: { total: 20 }, outputTokens: { total: 40 } }, warnings: [] };
    } });
    const result = await generateText({ model, prompt: "summarize", output: Output.object({ schema: CHECKPOINT_SCHEMA }) });
    expect(result.output).toEqual(valid);
    expect(CHECKPOINT_SCHEMA.parse(valid)).toEqual(valid);
    for (const properties of [{}, { ...valid, goal: { type: "string" } }, { ...valid, remaining: [1] }]) {
      expect(CHECKPOINT_SCHEMA.safeParse({ type: "object", properties }).success).toBe(false);
    }
  });
});
