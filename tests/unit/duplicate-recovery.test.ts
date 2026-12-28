import { afterEach, describe, expect, it, vi } from "vitest";
import { type ModelMessage, type LanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { BaseAgentBase, EDuplicateLoopAction, type OnDuplicateToolLoopCallback } from "../../src/agent/base-agent.js";
import { DuplicateLoopHandler } from "../../src/agent/duplicate-loop-handler.js";
import { runCmdTool } from "../../src/tools/run-cmd.tool.js";
import { returnedToBlockedCommand, withLoopAdvice, beforeBlockedCommands, BLOCKED_COMMAND_ERROR, DUPLICATE_ADVICE_PREFIX, isRepeatedCommand, getDuplicateToolCallLoopInfo } from "../../src/utils/prepare-step.js";
import { AiProviderService } from "../../src/services/ai-provider.service.js";
import { CommandProcessService } from "../../src/services/command-process.service.js";
import * as retry from "../../src/utils/llm-retry.js";

const input = { command: "printf ok", cwd: "/tmp", mode: "foreground" };
function call(id: string): ModelMessage {
  return { role: "assistant", content: [{ type: "tool-call", toolCallId: id, toolName: "run_cmd", input }] };
}
function result(id: string, exitCode: number): ModelMessage {
  return { role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "run_cmd",
    output: { type: "json", value: { exitCode } } }] };
}
const turn: ModelMessage = { role: "user", content: "Check current readings" };
const history = [turn, call("a"), result("a", 0), call("b"), result("b", 1), call("c"), result("c", 1)];
const loop = getDuplicateToolCallLoopInfo(3, history);

class Agent extends BaseAgentBase {
  constructor(model: LanguageModel, callback: OnDuplicateToolLoopCallback) {
    super({ maxSteps: 5, contextWindow: 32000 });
    this._buildAgent(model, "Check readings", { run_cmd: runCmdTool }, { onDuplicateToolLoop: callback });
  }
  run() { return this._agent!.generate({ messages: [turn, call("a"), result("a", 0)] }); }
}

afterEach(() => vi.restoreAllMocks());

describe("duplicate command recovery", () => {
  it("blocks repeated successful commands but allows a retry, changed commands and new turns", () => {
    const ok = [turn, call("1"), result("1", 0)];
    expect(isRepeatedCommand({ ...input, reasoning: "again", timeout: 31 }, ok)).toBe(true);
    expect(isRepeatedCommand(input, [...ok, { role: "assistant", content: [
      { type: "tool-call", toolName: "think", toolCallId: "t", input: {} },
    ] }])).toBe(true);
    expect(isRepeatedCommand(input, [turn, call("1"), result("1", 1)])).toBe(false);
    expect(isRepeatedCommand(input, [call("1"), result("1", 1), call("2"), result("2", 1)])).toBe(true);
    expect(isRepeatedCommand({ ...input, cwd: "/other" }, ok)).toBe(false);
    expect(isRepeatedCommand({ ...input, command: "different" }, ok)).toBe(false);
    expect(isRepeatedCommand(input, [...ok, turn])).toBe(false);
    expect(getDuplicateToolCallLoopInfo(3, [...ok, turn, call("b"), call("c")]).isLoopDetected).toBe(false);
  });

  it("retains the first real result and counts retries through automated advice", () => {
    const blocked: ModelMessage = { role: "tool", content: [{ type: "tool-result", toolName: "run_cmd",
      toolCallId: "b", output: { type: "json", value: { error: BLOCKED_COMMAND_ERROR } } }] };
    const advice: ModelMessage = { role: "assistant", content: DUPLICATE_ADVICE_PREFIX + "Use a different approach." };
    const ok = [turn, call("a"), result("a", 0)];
    const attempts = [...ok, call("b"), blocked, advice, call("b"), blocked];
    expect(getDuplicateToolCallLoopInfo(3, attempts).duplicateCount).toBe(3);
    expect(beforeBlockedCommands(attempts)).toEqual(ok);
    expect(beforeBlockedCommands(history)).toEqual(history);
    const advised = withLoopAdvice(attempts, DUPLICATE_ADVICE_PREFIX + "Use a different approach.");
    const other: ModelMessage = { role: "assistant", content: [
      { type: "tool-call", toolName: "run_cmd", toolCallId: "other", input: { ...input, command: "another" } },
    ] };
    const detour = [...advised, other, result("other", 0)];
    expect(isRepeatedCommand(input, detour)).toBe(true);
    expect(isRepeatedCommand(input, [...detour, turn])).toBe(false);
    expect(returnedToBlockedCommand([...detour, call("b"), blocked])).toBe(true);
    expect(returnedToBlockedCommand(attempts)).toBe(false);
  });

  it("blocks before spawn and delivers the suggestion to the next model step with the same tools", async () => {
    const spawn = vi.spyOn(CommandProcessService.getInstance(), "spawnProcessAsync").mockRejectedValue(new Error("unexpected process"));
    const advise = vi.fn(async () => ({ recommendation: "inspect a different source" }));
    const prompts: string[] = [];
    const model = new MockLanguageModelV4({
      doGenerate: async options => {
        prompts.push(JSON.stringify(options.prompt));
        const count = prompts.length;
        if (count < 4) expect(options.tools?.some(t => t.name === "run_cmd")).toBe(true);
        else expect(options.tools ?? []).toHaveLength(0);
        const usage = { inputTokens: { total: 200 }, outputTokens: { total: 10 } };
        if (count === 4) return {
          content: [{ type: "text", text: "done" }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [],
        };
        return {
          content: [{ type: "tool-call", toolCallId: "step" + count, toolName: "run_cmd", input: JSON.stringify(input) }],
          finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage, warnings: [],
        };
      },
    });
    await new Agent(model, advise).run();
    expect(spawn).not.toHaveBeenCalled();
    expect(prompts[1]).toContain("Duplicate command blocked");
    expect(prompts[2]).toContain("inspect a different source");
    expect(prompts[3]).toContain("Tools are now disabled");
    expect(advise).toHaveBeenCalledTimes(1);
  });

  it("uses the current task, real repeat count and bounded recent context, then stops the same loop", async () => {
    const handler = new DuplicateLoopHandler();
    const state = { activeSignature: null, adviserAttemptsRemaining: 1 };
    vi.spyOn(AiProviderService.getInstance(), "getModel").mockReturnValue(new MockLanguageModelV4());
    const advise = vi.spyOn(retry, "generateObjectWithRetryAsync").mockResolvedValue({ object: { recommendation: "use another tool" } });
    const data: ModelMessage[] = [{role:"user", content: "old task".repeat(90000)}, ...history];
    expect(await handler.handleAsync(loop, 30, data, state)).toEqual({ recommendation: "use another tool" });
    const request = advise.mock.calls[0][0];
    expect(JSON.parse(String(request.prompt))).toMatchObject({ currentTask: turn.content, duplicateCount: 3 });
    expect(request.prompt).not.toContain("old task");
    expect(await handler.handleAsync(loop, 31, data, state)).toBe(EDuplicateLoopAction.HardStop);
    expect(advise).toHaveBeenCalledTimes(1);
  });

  it("propagates cancellation and discards late advice", async () => {
    const controller = new AbortController();
    vi.spyOn(AiProviderService.getInstance(), "getModel").mockReturnValue(new MockLanguageModelV4());
    const advise = vi.spyOn(retry, "generateObjectWithRetryAsync").mockImplementation(async () => {
      controller.abort();
      return { object: { recommendation: "stale" } };
    });
    const request = new DuplicateLoopHandler().handleAsync(loop, 3, history,
      { activeSignature: null, adviserAttemptsRemaining: 1 }, controller.signal);
    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    expect(advise.mock.calls[0][0].retryOptions?.abortSignal).toBe(controller.signal);
  });
});
