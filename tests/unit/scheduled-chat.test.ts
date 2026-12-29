import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tool } from "ai";
import { z } from "zod";
import { scheduledTaskSchema } from "../../src/shared/schemas/cron.schemas.js";
import { MockLanguageModelV4 } from "ai/test";
import { writeTestConfigAsync } from "../helpers/test-config.js";
import { CronAgent } from "../../src/agent/cron-agent.js";
import { alertSchema, AlertSources, formatAlert, formatTaskProblem, usesAlertItems } from "../../src/agent/scheduled-alert.js";
import { ScheduledRun } from "../../src/agent/scheduled-run.js";
import { migrateTaskHistory } from "../../src/migrations/task-history.js";
import { connect } from "@lancedb/lancedb";
import { TaskHistory } from "../../src/services/task-history.js";
import { ConfigService } from "../../src/services/config.service.js";
import { AiProviderService } from "../../src/services/ai-provider.service.js";
import { McpService } from "../../src/services/mcp.service.js";
import { PromptService } from "../../src/services/prompt.service.js";
import { executeCronTaskAsync } from "../../src/executors/cron-task-executor.js";
import { countTokens } from "../../src/utils/token-tracker.js";
import type { IScheduledTask } from "../../src/shared/types/index.js";
import * as checkpoint from "../../src/utils/checkpoint-compaction.js";

const task: IScheduledTask = {
  taskId: "test", name: "Monitor", description: "Mock", instructions: "Alert on change",
  enabled: true, lastRunAt: null, lastRunStatus: null, lastRunError: null,
  createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
  messageHistory: [], messageSummary: null, summaryGeneratedAt: null,
  schedule: { type: "interval", every: { hours: 1, minutes: 0 }, timezone: "UTC", offsetFromDayStart: { hours: 0, minutes: 0 } }, tools: ["send_message", "get_previous_message"],
  notifyUser: false, messageDedupEnabled: true,
};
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

async function configure(model: MockLanguageModelV4) {
  await writeTestConfigAsync(join(dir, "config.yaml"));
  await ConfigService.getInstance().initializeAsync();
  vi.spyOn(PromptService.getInstance(), "getPromptAsync").mockResolvedValue("Scheduled job");
  vi.spyOn(McpService.getInstance(), "ensureConnectedAsync").mockResolvedValue();
  const ai = AiProviderService.getInstance();
  vi.spyOn(ai, "getModel").mockReturnValue(model);
  vi.spyOn(ai, "getContextWindow").mockReturnValue(32000);
  vi.spyOn(ai, "getSupportsVision").mockReturnValue(false);
  vi.spyOn(ai, "getStructuredOutputMode").mockReturnValue("tool_emulated");
}

describe("Scheduled task chat", () => {
  it("imports JSON and LanceDB chronologically, skips other tasks and survives retries", async () => {
    const path = join(dir, "vectors");
    const connection = await connect(path);
    const first = "2026-01-01T10:00:00.000Z";
    const second = "2026-01-02T10:00:00.000Z";
    const table = await connection.createTable("cron-messages", [
      { collection: task.taskId, content: "same message", createdAt: first },
      { collection: task.taskId, content: "newer", createdAt: second },
      { collection: "other", content: "private elsewhere", createdAt: second },
    ]);
    table.close();
    connection.close();
    const legacy = { ...task, messageSummary: "older notes", summaryGeneratedAt: task.createdAt,
      messageHistory: [{ messageId: "a", sentAt: first, content: "same message" }] };
    expect(await migrateTaskHistory([legacy], path, false)).toBe(3);
    expect(await migrateTaskHistory([legacy], path)).toBe(0);
    expect(TaskHistory.hasImported(task.taskId)).toBe(true);
    expect(await migrateTaskHistory([legacy], path)).toBe(0);
    const h = new TaskHistory(task.taskId, "check", true);
    try {
      const turns = h.context(10000);
      expect(turns).toContain("older notes");
      expect(turns.indexOf("same message")).toBeLessThan(turns.indexOf("newer"));
      expect(turns).toContain("Sent: newer");
      expect(turns).not.toContain("finish_task");
      expect(JSON.stringify(turns)).not.toContain("private elsewhere");
      expect(h.read().runs?.map(r => r.delivery)).toEqual(["dispatched", "dispatched", "historical"]);
    } finally { h.close(); }
  });

  it("rolls back a partial migration before sealing it", () => {
    const h = new TaskHistory(task.taskId, "check", true);
    try {
      expect(() => h.importEvents([
        { kind: "message", at: task.createdAt, text: "ok" },
        { kind: "message", at: "invalid", text: "bad" },
      ], true)).toThrow();
      expect(h.context(10000)).toBe("");
      expect(TaskHistory.hasImported(task.taskId)).toBe(false);
    } finally { h.close(); }
  });

  it("reopens recent complete turns within budget, isolates tasks and pages archived calls", () => {
    const data = "🌍".repeat(9000);
    for (let i = 1; i <= 7; i++) {
      const h = new TaskHistory(task.taskId, "activation " + i, false);
      if (i === 1) h.record(1, [{ name: "probe", result: { password: "hidden", data } }]);
      h.finish({ ...silent, summary: "result " + i }, "silent");
      h.close();
    }
    const h = new TaskHistory(task.taskId, "dry run", true);
    const all = h.context(10000);
    expect(all).toContain("result 1");
    expect(h.context(0)).toBe("");
    const lastTwo = all.replace(/^Run #[1-5] .*\n/gm, "");
    const budget = countTokens([{ role: "user", content: lastTwo }]);
    expect(h.context(budget)).toBe(lastTwo);
    expect(h.context(budget - 1)).not.toContain("result 6");
    expect(JSON.stringify(all)).not.toContain("probe");
    const page = h.read();
    expect(page.nextBefore).toBe(3);
    expect(h.read(3).runs?.map(r => r.runId)).toEqual([2, 1]);
    const first = h.read(undefined, 1, 1);
    const second = h.read(undefined, 1, 1, first.nextOffset!);
    expect(JSON.parse(first.page! + second.page!).calls[0].result).toEqual({ password: "[REDACTED]", data });
    h.finish(alert, "dispatched");
    h.close();
    const other = new TaskHistory("other", "start", true);
    expect(other.context(10000)).toBe("");
    expect(other.read(undefined, 1)).toHaveProperty("error");
    other.close();
    const again = new TaskHistory(task.taskId, "start", true);
    expect(again.context(10000)).toEqual(all);
    again.close();
  });

  it("retains the last dispatch across silent runs, without injecting old assistant replies", () => {
    for (let i = 0; i < 10; i++) {
      const h = new TaskHistory(task.taskId, "check", false);
      try {
        if (i === 0) h.finish(alert, "dispatched");
        else h.finish({ ...silent, summary: "Check " + i + " observation".repeat(40) }, "silent");
      } finally { h.close(); }
    }
    const h = new TaskHistory(task.taskId, "preview", true);
    try {
      const data = h.context(170);
      expect(data).toContain("Sent: changed");
      expect(data).toContain("Check 9");
      expect(data).not.toContain("Check 1 ");
      expect(countTokens([{ role: "user", content: data }])).toBeLessThanOrEqual(170);
      expect(h.context(10000).match(/Sent: changed/g)).toHaveLength(1);
    } finally { h.close(); }
  });

  it("keeps the underlying result after the live variable expires without injecting it into a later prompt", () => {
    const run = new ScheduledRun(task, "start", 10000, false);
    const stub = run.variables.maybeCapture("probe", "detail-only", true);
    run.onStep([
      { role: "assistant", content: [{ type: "tool-call", toolName: "probe", toolCallId: "x", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolName: "probe", toolCallId: "x", output: { type: "text", value: JSON.stringify(stub) } }] },
    ]);
    run.history.finish(silent, "silent");
    run.history.close();
    const h = new TaskHistory(task.taskId, "read", true);
    expect(JSON.parse(h.read(undefined, 1, 1).page!).captured[0].value).toBe("detail-only");
    expect(JSON.stringify(h.context(10000))).not.toContain("detail-only");
    h.close();
  });

  it("does not mistake failed dispatch for a sent alert and keeps overlong reports retrievable", async () => {
    const run = new ScheduledRun(task, "start", 10000, false);
    run.finish = { ...alert, message: "hello ".repeat(12000) };
    await expect(run.complete(async () => { throw Error("offline"); })).rejects.toThrow("offline");
    run.history.close();
    const h = new TaskHistory(task.taskId, "read", true);
    const prompt = JSON.stringify(h.context(200));
    expect(prompt).toContain("failed");
    expect(prompt).toContain("private");
    expect(prompt).not.toContain("hello");
    expect(h.read(undefined, 1).page).toContain("hello");
    h.close();
  });

  it("formats changes once and records exactly the public message in history", async () => {
    const watcher = { ...task, tools: ["mcp.searxng.web_url_read", "finish_task"] };
    const run = new ScheduledRun(watcher, "start", 10000, false);
    const sender = vi.fn().mockResolvedValue("accepted");
    try {
      const finish = run.tools().finish_task.execute!;
      const options = { toolCallId: "done", messages: [] };
      await expect(finish(alert, options)).resolves.toHaveProperty("error");
      expect(run.finish).toBeUndefined();
      const toolName = "mcp.searxng.web_url_read";
      run.onStep([
        { role: "assistant", content: [{ type: "tool-call", toolName, toolCallId: "read", input: { url: "https://rail.example/" } }] },
        { role: "tool", content: [{ type: "tool-result", toolName, toolCallId: "read",
          output: { type: "text", value: "[Aurora](/1) and https://rail.example/2" } }] },
      ]);
      await finish({ ...alert, message: "Sleeper deals", items: [
        { text: "€95 → €70", basis: "direct", source: "Aurora", when: "09:00", url: "https://rail.example/1" },
        { text: "€99 → €75", basis: "direct", source: "NightJet", url: "https://rail.example/2" },
      ] }, options);
      const result = await run.complete(sender);
      const rendered = "**Sleeper deals**\n\n- [Aurora](https://rail.example/1) · 09:00 · €95 → €70\n- [NightJet](https://rail.example/2) · €99 → €75";
      expect(sender).toHaveBeenCalledExactlyOnceWith(rendered);
      expect(result.text).toBe("private");
      expect(run.history.context(10000)).toContain("Sent: " + rendered);
      await expect(run.complete(sender)).rejects.toThrow("already completed");
    } finally { run.history.close(); }
  });

  it("discards stray items on silent checks and preserves free-form reports and reminders", async () => {
    const web = { ...task, tools: ["fetch_rss", "send_message"] };
    const run = new ScheduledRun(web, "start", 0, true);
    const send = vi.fn();
    try {
      expect(run.structuredAlert).toBe(true);
      await run.tools().finish_task.execute!({ ...silent, items: [{ text: "stray" }] }, { toolCallId: "id", messages: [] });
      await run.complete(send);
      expect(send).not.toHaveBeenCalled();
      expect(run.finish).toEqual(silent);
      expect(usesAlertItems({ ...web, notifyUser: true })).toBe(false);
      expect(usesAlertItems({ ...web, schedule: { type: "once", runAt: task.createdAt,
        timezone: "UTC", offsetFromDayStart: { hours: 0, minutes: 0 } } })).toBe(false);
    } finally { run.history.close(); }
  });

  it("keeps alert fields on one line and rejects unsafe source links", () => {
    expect(alertSchema.safeParse({ ...alert, items: [{ text: "New https://example.org", basis: "direct", url: "https://example.org" }] }).success).toBe(false);
    for (const url of ["http:///url?q=bad", "javascript:alert(1)", "https://user:pass@bad.example", "https://a.example/\n- injected"]) {
      expect(alertSchema.safeParse({ ...alert, items: [{ text: "A", basis: "direct", url }] }).success).toBe(false);
    }
    const rendered = formatAlert("One\nchange", [{ text: "a\n- b", basis: "direct", source: "A]B", url: "https://example.org/a(b)" }]);
    expect(rendered.split("\n")).toHaveLength(3);
    expect(rendered).toContain("[A\\]B](https://example.org/a%28b%29)");
    expect(rendered).toContain("a - b");
  });

  it("distinguishes preview-only evidence and secondhand claims from actual page reads", () => {
    const value = alertSchema.parse({ ...alert, items: [
      { text: "Opening delayed", basis: "snippet", url: "https://rail.example/1" },
      { text: "Service may resume tomorrow", basis: "indirect", url: "" },
    ] });
    const text = formatAlert(value.message, value.items!);
    expect(text).toContain("[rail.example](https://rail.example/1) · Search snippet · Opening delayed");
    expect(text).toContain("- Unconfirmed · Service may resume tomorrow");
  });

  it("keeps the original source URL and prevents an invented link or overconfident heading", () => {
    const sources = new AlertSources();
    sources.record([{ url: "https://news.example/1234" }]);
    const text = sources.render("Transit", "All verified", [
      { text: "A", basis: "snippet", url: "https://news.example/1234" },
      { text: "B", basis: "direct", url: "https://news.example/123" },
    ]);
    expect(text).toBe("**Transit**\n\n- [news.example](https://news.example/1234) · Search snippet · A\n- Unconfirmed · B");
  });

  it("shows a compact local failure without dumping task ids or code blocks", () => {
    const problem = formatTaskProblem({ ...task, taskId: "internal-id", schedule: { ...task.schedule, timezone: "Europe/Prague" } },
      "failed", "Scheduled task ended without finish_task", new Date("2026-12-29T09:45:28Z"));
    expect(problem).toContain("**Monitor**");
    expect(problem).toContain("10:45");
    expect(problem).toContain("stopped before submitting");
    expect(problem).not.toMatch(/internal-id|finish_task|```/);
  });

  it("requires a valid terminal decision and blocks unauthorized messages", async () => {
    const run = new ScheduledRun({ ...task, tools: ["think"] }, "start", 0, true);
    const finish = run.tools().finish_task.execute!;
    expect(await finish(alert, { toolCallId: "finish", messages: [] })).toHaveProperty("error");
    await expect(run.complete(vi.fn())).rejects.toThrow("without finish_task");
    await finish(silent, { toolCallId: "finish", messages: [] });
    const sender = vi.fn();
    await run.complete(sender);
    expect(sender).not.toHaveBeenCalled();
    run.history.close();
  });

  it.each(["once", "interval"] as const)("never forwards the internal summary for %s", async kind => {
    const send = vi.fn();
    const ui = vi.fn();
    const schedule = kind === "once"
      ? { type: kind, runAt: task.createdAt, timezone: "UTC", offsetFromDayStart: { hours: 0, minutes: 0 } }
      : task.schedule;
    await executeCronTaskAsync({ ...task, schedule, notifyUser: true }, {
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

  it("rejects unavailable or history-only observation requirements", () => {
    for (const name of ["unknown", "send_message", "get_run_history"]) {
      expect(scheduledTaskSchema.safeParse({ ...task, tools: ["get_run_history", ...task.tools],
        requireAnyResultFrom: [name] }).success).toBe(false);
    }
  });

  it("does not deliver on stale history, tool errors, empty results or mixed finishes", async () => {
    const run = new ScheduledRun({ ...task, tools: ["probe", "finish_task"],
      requireAnyResultFrom: ["probe"] }, "start", 10000, false);
    const finish = run.tools().finish_task.execute!;
    const sender = vi.fn();
    const probe = (value: string, error = false) => run.onStep([
      { role: "assistant", content: [{ type: "tool-call", toolName: "probe", toolCallId: "p", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolName: "probe", toolCallId: "p",
        output: { type: error ? "error-text" : "text", value } }] },
    ]);
    try {
      probe("[]");
      probe("timed out", true);
      probe('[{"type":"text","text":"MCP_TOOL_FAILED (isError=true)"},{"type":"text","text":"rate limited"}]');
      expect(await finish(alert, { toolCallId: "bad", messages: [] })).toHaveProperty("error");
      await expect(run.complete(sender)).rejects.toThrow("no successful source");
      probe("fresh");
      await finish(alert, { toolCallId: "ok", messages: [] });
      run.onStep([{ role: "assistant", content: [
        { type: "tool-call", toolName: "probe", toolCallId: "extra", input: {} },
        { type: "tool-call", toolName: "finish_task", toolCallId: "ok", input: alert },
      ] }]);
      await expect(run.complete(sender)).rejects.toThrow("without finish_task");
      expect(sender).not.toHaveBeenCalled();
      await finish(alert, { toolCallId: "alone", messages: [] });
      sender.mockResolvedValue(null);
      await expect(run.complete(sender)).rejects.toThrow("not accepted");
      await expect(run.complete(sender)).rejects.toThrow("already completed");
      expect(sender).toHaveBeenCalledTimes(1);
    } finally { run.history.close(); }
    const h = new TaskHistory(task.taskId, "check", true);
    try { expect(h.read(undefined, 1).delivery).toBe("failed"); } finally { h.close(); }
  });

  it("recovers a copied report with fresh work before a finish-only retry", async () => {
    const probe = vi.fn(async () => "fresh result");
    const name = "mcp.example.search";
    const watcher = { ...task, tools: [name, "finish_task"], requireAnyResultFrom: [name] };
    const h = new TaskHistory(task.taskId, "earlier", false);
    h.finish(alert, "dispatched");
    h.close();
    let calls = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        const i = ++calls;
        const usage = { inputTokens: { total: 250 }, outputTokens: { total: 20 } };
        if (i === 1 || i === 3) return {
          content: [{ type: "text", text: JSON.stringify({ runId: 2, finish_task: alert }) }],
          finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [],
        };
        return {
          content: [{ type: "tool-call", toolCallId: "id" + i, toolName: i === 2 ? name : "finish_task",
            input: JSON.stringify(i === 2 ? {} : silent) }],
          finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage, warnings: [],
        };
      },
    });
    await configure(model);
    vi.spyOn(McpService.getInstance(), "getTools").mockReturnValue({
      [name]: tool({ inputSchema: z.object({}), execute: probe }),
    });
    const send = vi.fn();
    const result = await CronAgent.getInstance().executeTaskAsync(watcher, send);
    expect(result.text).toBe("stable");
    expect(send).not.toHaveBeenCalled();
    expect(probe).toHaveBeenCalledTimes(1);
    const attempts = model.doGenerateCalls;
    expect(attempts).toHaveLength(4);
    expect(CronAgent.getInstance()["_providerInputTokens"]).toBe(250);
    for (const attempt of attempts.slice(0, 2)) {
      expect(attempt.tools?.map(t => t.name)).toEqual([name]);
      expect(attempt.toolChoice?.type).toBe("required");
    }
    expect(attempts[2].tools?.map(t => t.name)).toContain("finish_task");
    expect(attempts[3].tools?.map(t => t.name)).toEqual(["finish_task"]);
    expect(attempts[3].toolChoice?.type).toBe("required");
  });

  it("runs the real SDK loop, retains silent turns, uses normal mid-run compaction and stops at finish", async () => {
    let calls = 0;
    const compact = vi.spyOn(checkpoint, "compactWithCheckpointAsync").mockImplementation(async (opts) => ({
      messages: [{ role: "user", content: "COMPACTED" }, ...opts.messages.slice(-2)],
      originalTokens: 2000, compactedTokens: 500, passes: 1, converged: true,
      dagPath: [], dagNodeVisitCounts: {}, dagTerminationReason: "checkpoint_plain_text", maxLevelReached: "L1",
    }));
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        const i = ++calls;
        if (i === 4) return {
          content: [{ type: "text", text: "unrouted prose" }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: { inputTokens: { total: 250 }, outputTokens: { total: 20 } }, warnings: [],
        };
        if (i === 2) CronAgent.getInstance().updateContextWindow(512);
        return {
          content: [{ type: "tool-call", toolCallId: "id" + i,
            toolName: i === 2 ? "get_run_history" : "finish_task",
            input: JSON.stringify(i === 2 ? {} : i === 3 ? alert : silent) }],
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
          usage: { inputTokens: { total: 250 }, outputTokens: { total: 20 } }, warnings: [],
        };
      },
    });
    await configure(model);
    const send = vi.fn().mockResolvedValue("captured");
    const exec = () => CronAgent.getInstance().executeTaskAsync(task, send);
    expect((await exec()).text).toBe("stable");
    expect(send).not.toHaveBeenCalled();
    expect((await exec()).stepsCount).toBe(2);
    expect(CronAgent.getInstance()["_providerInputTokens"]).toBe(250);
    expect(send.mock.calls).toEqual([["changed"]]);
    expect(calls).toBe(3);
    expect(compact).toHaveBeenCalledTimes(1);
    const second = model.doGenerateCalls[1];
    expect(JSON.stringify(second.prompt)).toContain("stable");
    expect(second.prompt.some(m => m.role === "assistant")).toBe(false);
    expect(JSON.stringify(second.prompt)).toContain("after completed run #1");
    expect(second.tools?.map(x => x.name)).toContain("finish_task");
    expect(second.tools?.map(x => x.name)).not.toContain("send_message");
    expect(JSON.stringify(model.doGenerateCalls[2].prompt)).toContain("COMPACTED");
    const h = new TaskHistory(task.taskId, "read", true);
    expect(h.read(undefined, 2).steps).toEqual([1, 2]);
    expect(h.read(undefined, 2, 2).page).toContain("finish_task");
    expect(JSON.stringify(h.context(10000))).not.toContain("COMPACTED");
    h.close();
    // A prose-only answer can be repaired, with no second opportunity for side effects.
    expect((await exec()).text).toBe("stable");
    expect(model.doGenerateCalls[4].toolChoice).toEqual({ type: "required" });
    expect(model.doGenerateCalls[4].tools?.map(t => t.name)).toEqual(["finish_task"]);
    expect(JSON.stringify(model.doGenerateCalls[4].prompt)).toContain("unrouted prose");
    expect(send.mock.calls).toEqual([["changed"]]);
  });
});
