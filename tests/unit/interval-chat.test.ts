import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { CronAgent } from "../../src/agent/cron-agent.js";
import { IntervalRun } from "../../src/agent/interval-run.js";
import { IntervalHistory } from "../../src/services/interval-history.js";
import { ConfigService } from "../../src/services/config.service.js";
import { AiProviderService } from "../../src/services/ai-provider.service.js";
import { McpService } from "../../src/services/mcp.service.js";
import { PromptService } from "../../src/services/prompt.service.js";
import { executeCronTaskAsync } from "../../src/executors/cron-task-executor.js";
import { countTokens } from "../../src/utils/token-tracker.js";
import type { IScheduledTask } from "../../src/shared/types/index.js";
import * as checkpoint from "../../src/utils/checkpoint-compaction.js";

const task = {
  taskId: "test", name: "Monitor", description: "Mock", instructions: "Alert on change",
  schedule: { type: "interval" }, tools: ["send_message", "get_previous_message"],
  notifyUser: false, messageDedupEnabled: true,
} as IScheduledTask;
const silent = { notify: false, summary: "stable", message: "" };
const alert = { notify: true, summary: "private", message: "changed" };
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "interval-test-"));
  vi.stubEnv("BLACKDOGBOT_DATA_DIR", dir);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("Interval task chat", () => {
  it("reopens recent complete turns within budget, isolates tasks and pages archived calls", () => {
    const data = "🌍".repeat(9000);
    for (let i = 1; i <= 7; i++) {
      const h = new IntervalHistory(task.taskId, "activation " + i, false);
      if (i === 1) h.record(1, [{ name: "probe", result: { password: "hidden", data } }]);
      h.finish({ ...silent, summary: "result " + i }, "silent");
      h.close();
    }
    const h = new IntervalHistory(task.taskId, "dry run", true);
    const all = h.messages(10000);
    expect(all.length).toBe(14);
    expect(h.messages(0)).toEqual([]);
    const budget = countTokens(all.slice(-4));
    expect(h.messages(budget)).toEqual(all.slice(-4));
    expect(h.messages(budget - 1)).toEqual(all.slice(-2));
    expect(JSON.stringify(all)).not.toContain("probe");
    const page = h.read();
    expect(page.nextBefore).toBe(3);
    expect(h.read(3).runs?.map(r => r.runId)).toEqual([2, 1]);
    const first = h.read(undefined, 1, 1);
    const second = h.read(undefined, 1, 1, first.nextOffset!);
    expect(JSON.parse(first.page! + second.page!).calls[0].result).toEqual({ password: "[REDACTED]", data });
    h.finish(alert, "dispatched");
    h.close();
    const other = new IntervalHistory("other", "start", true);
    expect(other.messages(10000)).toEqual([]);
    expect(other.read(undefined, 1)).toHaveProperty("error");
    other.close();
    const again = new IntervalHistory(task.taskId, "start", true);
    expect(again.messages(10000)).toEqual(all);
    again.close();
  });

  it("keeps the underlying result after the live variable expires without injecting it into a later prompt", () => {
    const run = new IntervalRun(task, "start", 10000, false);
    const stub = run.variables.maybeCapture("probe", "detail-only", true);
    run.onStep([
      { role: "assistant", content: [{ type: "tool-call", toolName: "probe", toolCallId: "x", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolName: "probe", toolCallId: "x", output: { type: "json", value: stub as never } }] },
    ]);
    run.history.finish(silent, "silent");
    run.history.close();
    const h = new IntervalHistory(task.taskId, "read", true);
    expect(JSON.parse(h.read(undefined, 1, 1).page!).captured[0].value).toBe("detail-only");
    expect(JSON.stringify(h.messages(10000))).not.toContain("detail-only");
    h.close();
  });

  it("does not mistake failed dispatch for a sent alert and keeps overlong reports retrievable", async () => {
    const run = new IntervalRun(task, "start", 10000, false);
    run.finish = { ...alert, message: "hello ".repeat(12000) };
    await expect(run.complete(async () => { throw Error("offline"); })).rejects.toThrow("offline");
    run.history.close();
    const h = new IntervalHistory(task.taskId, "read", true);
    const prompt = JSON.stringify(h.messages(200));
    expect(prompt).toContain("failed");
    expect(prompt).toContain("private");
    expect(prompt).not.toContain("hello");
    expect(h.read(undefined, 1).page).toContain("hello");
    h.close();
  });

  it("requires a valid terminal decision and blocks unauthorized messages", async () => {
    const run = new IntervalRun({ ...task, tools: ["think"] }, "start", 0, true);
    const finish = run.tools().finish_task.execute!;
    expect(await finish(alert, {} as never)).toHaveProperty("error");
    await expect(run.complete(vi.fn())).rejects.toThrow("without finish_task");
    await finish(silent, {} as never);
    const sender = vi.fn();
    await run.complete(sender);
    expect(sender).not.toHaveBeenCalled();
    run.history.close();
  });

  it("never forwards the internal summary a second time for notifyUser=true", async () => {
    const send = vi.fn();
    const ui = vi.fn();
    await executeCronTaskAsync({ ...task, notifyUser: true }, {
      broadcastToNotificationChannelsAsync: send, broadcastCronMessage: ui,
      logInfo: vi.fn(), openJobLogAsync: vi.fn(), closeJobLog: vi.fn(), getJobLogPath: () => "",
      executeTaskAsync: async (_, sender) => {
        await sender(alert.message);
        return { text: alert.summary, stepsCount: 1 };
      },
    });
    expect(send.mock.calls).toEqual([[alert.message]]);
    expect(ui.mock.calls).toEqual([[task.name, alert.message]]);
  });

  it("runs the real SDK loop, retains silent turns, uses normal mid-run compaction and stops at finish", async () => {
    let calls = 0;
    const compact = vi.spyOn(checkpoint, "compactWithCheckpointAsync").mockImplementation(async (opts) => ({
      messages: [{ role: "user", content: "COMPACTED" }, ...opts.messages.slice(-2)],
      originalTokens: 2000, compactedTokens: 500, passes: 1, converged: true,
    } as never));
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        const i = ++calls;
        if (i === 4) return {
          content: [{ type: "text", text: "unrouted prose" }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: { inputTokens: { total: 250 }, outputTokens: { total: 20 } }, warnings: [],
        } as never;
        if (i === 2) (CronAgent.getInstance() as any)._forceCompactionOnNextStep = true;
        return {
          content: [{ type: "tool-call", toolCallId: "id" + i,
            toolName: i === 2 ? "get_run_history" : "finish_task",
            input: JSON.stringify(i === 2 ? {} : i === 3 ? alert : silent) }],
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
          usage: { inputTokens: { total: 250 }, outputTokens: { total: 20 } }, warnings: [],
        } as never;
      },
    });
    vi.spyOn(ConfigService.getInstance(), "getConfig").mockReturnValue({ scheduler: {}, ai: {}, logging: {} } as never);
    vi.spyOn(PromptService.getInstance(), "getPromptAsync").mockResolvedValue("<once_only>LEGACY</once_only>");
    vi.spyOn(McpService.getInstance(), "ensureConnectedAsync").mockResolvedValue();
    const ai = AiProviderService.getInstance();
    vi.spyOn(ai, "getModel").mockReturnValue(model);
    vi.spyOn(ai, "getContextWindow").mockReturnValue(32000);
    vi.spyOn(ai, "getSupportsVision").mockReturnValue(false);
    vi.spyOn(ai, "getStructuredOutputMode").mockReturnValue("auto" as never);
    const send = vi.fn().mockResolvedValue("captured");
    const exec = () => CronAgent.getInstance().executeTaskAsync(task, send, () => task.taskId, { toolCallHistory: [] });
    expect((await exec()).text).toBe("stable");
    expect(send).not.toHaveBeenCalled();
    expect((await exec()).stepsCount).toBe(2);
    expect(send.mock.calls).toEqual([["changed"]]);
    expect(calls).toBe(3);
    expect(compact).toHaveBeenCalledTimes(1);
    const second = model.doGenerateCalls[1];
    expect(JSON.stringify(second.prompt)).toContain("stable");
    expect(JSON.stringify(second.prompt)).toContain("after completed run #1");
    expect(JSON.stringify(second.prompt)).not.toContain("LEGACY");
    expect(second.tools?.map(x => x.name)).not.toContain("send_message");
    expect(JSON.stringify(model.doGenerateCalls[2].prompt)).toContain("COMPACTED");
    const h = new IntervalHistory(task.taskId, "read", true);
    expect(h.read(undefined, 2).steps).toEqual([1, 2]);
    expect(h.read(undefined, 2, 2).page).toContain("finish_task");
    expect(JSON.stringify(h.messages(10000))).not.toContain("COMPACTED");
    h.close();
    // A prose-only answer can be repaired, with no second opportunity for side effects.
    expect((await exec()).text).toBe("stable");
    expect(model.doGenerateCalls[4].tools?.map(t => t.name)).toEqual(["finish_task"]);
    expect(JSON.stringify(model.doGenerateCalls[4].prompt)).toContain("unrouted prose");
    expect(send.mock.calls).toEqual([["changed"]]);
  });
});
