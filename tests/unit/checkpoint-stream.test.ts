import { afterEach, describe, expect, it, vi } from "vitest";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { configSchema } from "../../src/shared/schemas/config.schemas.js";
import { TaskProgress } from "../../src/utils/task-progress.js";
import { AiProviderService } from "../../src/services/ai-provider.service.js";
import { CheckpointProgress } from "../../src/utils/checkpoint-progress.js";
import { getCurrentLlmCallType } from "../../src/utils/llm-call-context.js";
import { generateTextWithRetryAsync } from "../../src/utils/llm-retry.js";

afterEach(() => vi.restoreAllMocks());

function checkpoint(fetch: typeof globalThis.fetch, maxAttempts = 1) {
  vi.spyOn(AiProviderService.getInstance(), "getActiveProvider").mockReturnValue("openai-compatible");
  const model = createOpenAICompatible({ name: "openai-compatible", baseURL: "http://local.invalid/v1", fetch })("test");
  const progress = new CheckpointProgress();
  const result = generateTextWithRetryAsync({
    model, prompt: "Summarize", progress, inheritAgentProfile: true,
    retryOptions: { callType: "summarization", maxAttempts },
  });
  return { progress, result };
}

function events(finish: string) {
  const chunks = [
    { choices: [], prompt_progress: { cache: 15, processed: 20, total: 20, time_ms: 10 } },
    { choices: [{ index: 0, delta: { reasoning_content: "private" }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content: "summary" }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
  ];
  return new Response(chunks.map(x => "data: " + JSON.stringify(x) + "\n\n").join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } });
}

describe("checkpoint streaming", () => {
  it("distinguishes an omitted reasoning setting from explicit opt-out", () => {
    const inherits = (compactionThinking?: boolean, supportsReasoning = true) => {
      const config = configSchema.shape.ai.parse({ provider: "openai-compatible", compactionThinking });
      return AiProviderService.prototype.inheritsCheckpointProfile.call({
        _activeRuntimeProvider: config.provider, _aiConfig: config, _supportsReasoningFormat: supportsReasoning,
      });
    };
    expect(inherits()).toBe(true);
    expect(inherits(false)).toBe(false);
    expect(inherits(undefined, false)).toBe(false);
  });

  it("cleans up cancelled checkpoints and ignores malformed counters", async () => {
    const chat = new TaskProgress();
    await expect(chat.run(() => TaskProgress.compact(async progress => {
      progress!.observe({ prompt_progress: { processed: 11, total: 10, time_ms: 0, cache: 0 } });
      expect(chat.currentCheckpoint()).toBe("Compacting history…");
      throw new Error("cancelled");
    }))).rejects.toThrow("cancelled");
    expect(chat.currentCheckpoint()).toBeUndefined();
    await TaskProgress.compact(async progress => { expect(progress).toBeUndefined(); });
  });

  it("preserves the agent profile and exposes only numeric progress", async () => {
    const { progress, result } = checkpoint(async (_, init) => {
      expect(getCurrentLlmCallType()).toBe("agent_primary");
      expect(JSON.parse(String(init?.body))).toMatchObject({ stream: true, return_progress: true });
      return events("stop");
    });
    expect(await result).toEqual({ text: "summary" });
    expect(progress.render()).toBe("Compacting history · writing summary · 15 cached");
    expect(getCurrentLlmCallType()).toBeNull();
  });

  it("rejects partial summaries", async () => {
    const { result } = checkpoint(async () => events("length"));
    await expect(result).rejects.toThrow("Incomplete checkpoint stream");
  });

  it("retries without streaming if the endpoint rejects progress", async () => {
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.return_progress) {
        return Response.json({ error: { message: "Unsupported return_progress" } }, { status: 400 });
      }
      return Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
    });
    const { result } = checkpoint(fetch, 2);
    expect(await result).toEqual({ text: "ok" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
