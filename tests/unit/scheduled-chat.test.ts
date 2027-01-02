import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tool } from "ai";
import { z } from "zod";
import { MockLanguageModelV4 } from "ai/test";
import { writeTestConfigAsync } from "../helpers/test-config.js";
import { CronAgent } from "../../src/agent/cron-agent.js";
import { formatTaskProblem } from "../../src/agent/scheduled-alert.js";
import { Bot } from "grammy";
import { TelegramAdapter } from "../../src/platforms/telegram/adapter.js";
import { formatScheduledTask } from "../../src/utils/cron-format.js";
import { ScheduledRun, scheduledPrompt } from "../../src/agent/scheduled-run.js";
import { migrateTaskHistory } from "../../src/migrations/task-history.js";
import { connect } from "@lancedb/lancedb";
import { TelegramOutboxService } from "../../src/services/telegram-outbox.service.js";
import { finishSchema, TaskHistory } from "../../src/services/task-history.js";
import { ConfigService } from "../../src/services/config.service.js";
import { AiProviderService } from "../../src/services/ai-provider.service.js";
import { McpService } from "../../src/services/mcp.service.js";
import { PromptService } from "../../src/services/prompt.service.js";
import { SkillLoaderService } from "../../src/services/skill-loader.service.js";
import { executeCronTaskAsync } from "../../src/executors/cron-task-executor.js";
import { wrapToolSetWithVariables } from "../../src/utils/variable-store.js";
import { countTokens } from "../../src/utils/token-tracker.js";
import type { IScheduledTask } from "../../src/shared/types/index.js";
import * as checkpoint from "../../src/utils/checkpoint-compaction.js";
import * as retry from "../../src/utils/llm-retry.js";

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

  it("defers a link straddling a history page and resumes at its Unicode offset", () => {
    const data = "🌍".repeat(7800) + " https://news.example/" + "x".repeat(400);
    const source = new TaskHistory(task.taskId, "check", false);
    source.record(1, [{ name: "probe", result: { data } }]);
    source.finish(silent, "silent");
    source.close();
    const h = new TaskHistory(task.taskId, "next", true);
    try {
      const first = h.read(undefined, 1, 1);
      expect(first.continuationHint).toContain("nextOffset");
      expect(first.page).not.toContain("https");
      const second = h.read(undefined, 1, 1, first.nextOffset!);
      expect(second.page).toMatch(/^https:/);
      expect(JSON.parse(first.page! + second.page!).calls[0].result.data).toBe(data);
      expect(second.nextOffset).toBeNull();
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

  it("keeps the saved objective for loop review after a search reminder", async () => {
    const name = "mcp.searxng.searxng_web_search";
    const reader = "mcp.searxng.web_url_read";
    const watcher = { ...task, instructions: "Monitor station 437 for reopening.", tools: [name, reader, "finish_task"] };
    const ask = vi.spyOn(retry, "generateObjectWithRetryAsync").mockResolvedValue({
      object: { verdict: "waiting", evidence: "Checking a live service", recommendation: "" },
    });
    let calls = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        const i = ++calls;
        if (i > 5) throw new Error("Unexpected retry");
        return {
          content: [{ type: "tool-call", toolCallId: "id" + i, toolName: i < 5 ? name : "finish_task",
            input: JSON.stringify(i < 5 ? { query: "station" } : silent) }],
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
          usage: { inputTokens: { total: 250 }, outputTokens: { total: 20 } }, warnings: [],
        };
      },
    });
    await configure(model);
    const read = vi.fn();
    vi.spyOn(McpService.getInstance(), "getTools").mockReturnValue({
      [name]: tool({ inputSchema: z.object({query:z.string()}), execute: async () => "Two search results" }),
      [reader]: tool({ inputSchema: z.object({}), execute: read }),
    });
    const send = vi.fn();
    await CronAgent.getInstance().executeTaskAsync(watcher, send);
    const prompts = model.doGenerateCalls.map(c => JSON.stringify(c.prompt));
    expect(prompts[0]).not.toContain("Scheduled workflow reminder");
    expect(prompts[1]).toContain("distinguish discovery from reading");
    expect(prompts[4].match(/Scheduled workflow reminder/g)).toHaveLength(1);
    expect(ask).toHaveBeenCalledOnce();
    const review = JSON.parse(String(ask.mock.calls[0][0].prompt));
    expect(review.currentTask).toContain(watcher.instructions);
    expect(review.currentTask).not.toContain("Scheduled workflow reminder");
    expect(read).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("respects the first alert decision even with identical wording, long shared passages or a matching run number", async () => {
    const old = { ...alert, message: "Earlier status. ".repeat(15) + "Platform 2." };
    const previous = new TaskHistory(task.taskId, "first", false);
    previous.finish(old, "dispatched");
    previous.close();
    for (const choice of [
      silent, old,
      { ...alert, message: "Platform 3.\n\n" + old.message },
      { ...alert, message: "Train run #1 cancelled." },
    ]) {
      const job = new ScheduledRun(task, "again", 5000, true);
      const send = vi.fn().mockResolvedValue("accepted");
      try {
        const finish = job.tools().finish_task;
        expect(finish.inputSchema).toBe(finishSchema);
        expect(await finish.execute!(choice, { toolCallId: "decision", messages: [] })).toEqual({ finished: true });
        expect(job.shouldStop).toBe(true);
        await job.complete(send);
        if (choice.notify) expect(send).toHaveBeenCalledExactlyOnceWith(choice.message);
        else expect(send).not.toHaveBeenCalled();
      } finally { job.history.close(); }
    }
    const report = new ScheduledRun({ ...task, notifyUser: true }, "daily", 5000, true);
    try {
      expect(await report.tools().finish_task.execute!(old, {toolCallId: "daily", messages: []})).toMatchObject({finished:true});
    } finally { report.history.close(); }
  });

  it("pages only confirmed deliveries and keeps private notes out of full-message lookups", async () => {
    const long = "Long alert. ".repeat(260);
    for (let id = 1; id <= 8; id++) {
      const row = new TaskHistory(task.taskId, "check", false);
      try {
        row.finish({ ...alert, message: id === 8 ? long : "event " + id }, id === 7 ? "failed" : "dispatched");
      } finally { row.close(); }
    }
    const job = new ScheduledRun(task, "activation", 0, true);
    try {
      expect(await job.buildInstruction()).toBe("activation");
      const page = job.history.deliveries();
      expect(page.delivered.map(entry => entry.runId)).toEqual([8, 6, 5, 4, 3]);
      expect(page.delivered[0].message).toBe(long);
      expect(job.history.deliveries(page.nextBefore ?? undefined).delivered.map(entry => entry.runId)).toEqual([2, 1]);
      const get = job.tools().get_run_history.execute!;
      const opts = { toolCallId: "page", messages: [] };
      expect(await get({ deliveredOnly: true, runId: 7 }, opts)).toEqual({ delivered: [], nextBefore: null });
      expect(await get({ deliveredOnly: true, runId: 8 }, opts)).toEqual({ delivered: [{ runId: 8, message: long }], nextBefore: null });
    } finally { job.history.close(); }
  });

  it("preserves links beyond character 2000 in both automatic history and captured tool pages", async () => {
    const message = "A previous report. ".repeat(120) + "[Last item](https://example.org/final)";
    for (const text of [message, message + " #2"]) {
      const row = new TaskHistory(task.taskId, "check", false);
      try { row.finish({ ...alert, message: text }, "dispatched"); } finally { row.close(); }
    }
    const job = new ScheduledRun(task, "activation", 10_000, true);
    try {
      expect((await job.buildInstruction()).split("https://example.org/final")).toHaveLength(3);
      const tools = wrapToolSetWithVariables(job.tools(), () => job.variables);
      const result = await tools.get_run_history.execute!({ deliveredOnly: true }, { toolCallId: "page", messages: [] });
      expect(result).toMatchObject({ savedToVariable: "get_run_history_1" });
      expect(job.variables.get("get_run_history_1")).toEqual([
        { runId: 2, message: message + " #2" }, { runId: 1, message },
      ]);
    } finally { job.history.close(); }
  });

  it("fills one budget across pages and drops whole old alerts, never part of a report", () => {
    const alerts = Array.from({ length: 8 }, (_, i) => "story-" + i + " news".repeat(75) + " end-" + i);
    for (const message of alerts) {
      const row = new TaskHistory(task.taskId, "check", false);
      try { row.finish({ ...alert, message }, "dispatched"); } finally { row.close(); }
    }
    const h = new TaskHistory(task.taskId, "next", true);
    try {
      const tokens = (content: string) => countTokens([{ role: "user", content }]);
      const all = h.context(10_000, true);
      for (const message of alerts) expect(all).toContain(message);
      const budget = tokens(all) - 1;
      const recent = h.context(budget, true);
      expect(tokens(recent)).toBeLessThanOrEqual(budget);
      expect(recent).not.toContain("story-0");
      for (const message of alerts.slice(1)) expect(recent).toContain(message);
      expect(recent).toContain('"nextBefore":2');
      const tiny = h.context(110, true);
      expect(tiny).not.toContain("story-");
      expect(tiny).toContain('"lastDeliveredRun":8');
      expect(tokens(tiny)).toBeLessThanOrEqual(110);
      expect(h.deliveries(undefined, 8).delivered[0].message).toBe(alerts[7]);
    } finally { h.close(); }
  });

  it("checks the model's count and repacks whole alerts without charging the current task", async () => {
    const page = " weather".repeat(220);
    for (const label of ["first", "second", "third"]) {
      const row = new TaskHistory(task.taskId, "check", false);
      try { row.finish({ ...alert, message: label + page }, "dispatched"); } finally { row.close(); }
    }
    const job = new ScheduledRun(task, "current task", 1000, true);
    const tokenize = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ tokens: Array(1010).fill(1) }))
      .mockResolvedValueOnce(Response.json({ tokens: Array(900).fill(1) }));
    try {
      expect(await job.buildInstruction()).toContain("first" + page);
      expect(tokenize).not.toHaveBeenCalled();
      const text = await job.buildInstruction(8080);
      expect(tokenize).toHaveBeenCalledTimes(2);
      expect(tokenize.mock.calls[0][0]).toBe("http://127.0.0.1:8080/tokenize");
      const checked = JSON.parse(String(tokenize.mock.calls[1][1]?.body)).content;
      expect(checked).not.toContain("current task");
      expect(text).toBe(checked + "current task");
      expect(text).not.toContain("first");
      expect(text).toContain("second" + page);
      expect(text).toContain("third" + page);
      tokenize.mockRejectedValueOnce(new Error("offline"));
      const fallback = await job.buildInstruction(8080);
      expect(tokenize).toHaveBeenCalledTimes(3);
      expect(Buffer.byteLength(fallback.slice(0, -"current task".length))).toBeLessThanOrEqual(1000);
      expect(fallback).toContain("private");
    } finally { job.history.close(); }
  });

  it("keeps a genuine new decision even when it says unchanged or repeats a long URL", async () => {
    const url = "https://example.org/" + "link".repeat(75);
    const old = new TaskHistory(task.taskId, "earlier", false);
    old.finish({ ...alert, message: "[Previous month](" + url + ") 5%" }, "dispatched");
    old.close();
    const job = new ScheduledRun(task, "again", 5000, true);
    try {
      const message = "[Today's vote](" + url + ") keeps the rate unchanged at 5%.";
      const result = await job.tools().finish_task.execute!({ ...alert, message }, {toolCallId: "fresh", messages: []});
      expect(result).toEqual({finished:true});
      expect(job.finish?.message).toBe(message);
    } finally { job.history.close(); }
  });

  it("uses only the prior success time after a reset and replaces it with fresh observations", async () => {
    const lastRunAt = "2026-10-10T12:00:00.000Z";
    const watcher = { ...task, lastRunAt, lastRunStatus: "success" as const };
    const first = new ScheduledRun(watcher, "check", 5000, true);
    try {
      const instruction = await first.buildInstruction();
      expect(instruction).toContain("Last successful check: " + lastRunAt);
      expect(instruction).not.toContain("lastDeliveredRun");
      expect(first.history.deliveries().delivered).toEqual([]);
      expect(first.history.context(0, true, lastRunAt)).toBe("");
    } finally { first.history.close(); }
    const failed = new ScheduledRun({ ...watcher, lastRunStatus: "failure" }, "check", 5000, true);
    try { expect(await failed.buildInstruction()).toBe("check"); } finally { failed.history.close(); }
    const save = new TaskHistory(task.taskId, "now", false);
    try { save.finish(silent, "silent"); } finally { save.close(); }
    const next = new ScheduledRun(watcher, "again", 5000, true);
    try {
      const instruction = await next.buildInstruction();
      expect(instruction).toContain(silent.summary);
      expect(instruction).not.toContain(lastRunAt);
    } finally { next.history.close(); }
  });

  it("passes the model's Markdown unchanged from a web watcher to Telegram and history", async () => {
    const name = "mcp.searxng.searxng_web_search";
    const watcher = { ...task, tools: [name, "finish_task"] };
    const message = [
      "## Night trains", "", "| Route | Fare |", "| --- | ---: |",
      "| [Prague to Zurich](https://rail.example/2) | **€70** |",
      "", "> Check berth availability before booking.", "", "    train --list", "",
    ].join("\n");
    let calls = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        const i = ++calls;
        if (i > 2) throw new Error("Unexpected retry");
        return {
          content: [{ type: "tool-call", toolCallId: "id" + i, toolName: i === 1 ? name : "finish_task",
            input: JSON.stringify(i === 1 ? {} : { ...alert, message }) }],
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
          usage: { inputTokens: { total: 250 }, outputTokens: { total: 20 } }, warnings: [],
        };
      },
    });
    await configure(model);
    vi.spyOn(McpService.getInstance(), "getTools").mockReturnValue({
      [name]: tool({ inputSchema: z.object({}), execute: async () => "Prague to Zurich €70 https://rail.example/2" }),
    });
    const bot = new Bot("123:fake");
    const rich = vi.spyOn(bot.api, "sendRichMessage").mockResolvedValue({
      message_id: 1, date: 0, chat: { id: 123, type: "private", first_name: "Test" }, rich_message: { blocks: [] },
    });
    const plain = vi.spyOn(bot.api, "sendMessage").mockRejectedValue(new Error("Unexpected plain delivery"));
    const adapter = new TelegramAdapter(bot);
    const result = await CronAgent.getInstance().executeTaskAsync(watcher,
      text => adapter.sendMessageAsync({ platform: "telegram", userId: "123", text, replyToMessageId: null }));
    const finish = model.doGenerateCalls[1].tools?.find(t => t.name === "finish_task");
    if (finish?.type !== "function") throw new Error("Missing finish_task");
    expect(Object.keys(finish.inputSchema.properties ?? {}).sort()).toEqual(["lesson", "message", "notify", "summary"]);
    expect(rich).toHaveBeenCalledExactlyOnceWith("123", { markdown: message }, {});
    expect(plain).not.toHaveBeenCalled();
    expect(result.text).toBe(alert.summary);
    const history = new TaskHistory(task.taskId, "check", true);
    try {
      expect(history.context(10000)).toContain("Sent: " + message);
    } finally { history.close(); }
  });

  it.each(["fetch_rss", "mcp.searxng.web_url_read"])("keeps %s silent and rejects blank alerts", async name => {
    const run = new ScheduledRun({ ...task, tools: [name, "finish_task"] }, "start", 0, true);
    const send = vi.fn();
    try {
      const finish = run.tools().finish_task.execute!;
      const options = { toolCallId: "id", messages: [] };
      await expect(finish({ ...alert, message: "  \n " }, options)).resolves.toHaveProperty("error");
      await finish({ ...silent, message: "private notes" }, options);
      await run.complete(send);
      expect(send).not.toHaveBeenCalled();
      expect(run.finish).toEqual(silent);
    } finally { run.history.close(); }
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

  it("keeps a finish submitted alongside other work from authorizing delivery", async () => {
    const run = new ScheduledRun({ ...task, tools: ["probe", "finish_task"] }, "start", 10000, false);
    const finish = run.tools().finish_task.execute!;
    const sender = vi.fn();
    try {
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

  it("shows effective delivery and scopes change guidance to conditional alerts", () => {
    const report = { ...task, notifyUser: true };
    const muted = { ...task, tools: ["think"] };
    for (const [job, delivery] of [[task, "on_match"], [report, "every_run"], [muted, "silent"]] as const) {
      const run = new ScheduledRun(job, "now", 0, true);
      try {
        expect(formatScheduledTask(job)).toContain("Delivery: " + delivery);
        expect(formatScheduledTask(job)).not.toContain("Notify User: false");
        const prompt = scheduledPrompt("base", job, run);
        expect(prompt.includes("Omit recaps")).toBe(delivery === "on_match");
        expect(prompt.includes("west entrance")).toBe(delivery === "on_match");
        if (delivery === "on_match") {
          const examples = prompt.split("\n").filter(line => line.startsWith('{"notify"')).map(line => JSON.parse(line));
          expect(examples).toHaveLength(2);
          expect(examples[0]).toMatchObject({ notify: false, message: "" });
          expect(examples[0].summary).toContain("€8");
          expect(examples[1].notify).toBe(true);
          expect(examples[1].message).toContain("entrance");
          expect(examples[1].message).not.toContain("€8");
          expect(examples[1].summary).toContain("€8");
        }
      } finally { run.history.close(); }
    }
  });

  it("requests a report for every_run instead of silently accepting a missed reminder", async () => {
    const run = new ScheduledRun({ ...task, notifyUser: true }, "now", 0, true);
    const send = vi.fn().mockResolvedValue("accepted");
    const finish = run.tools().finish_task.execute!;
    const opts = { toolCallId: "id", messages: [] };
    try {
      expect(await finish(silent, opts)).toHaveProperty("error");
      expect(run.shouldStop).toBe(false);
      await finish(alert, opts);
      await run.complete(send);
      expect(send).toHaveBeenCalledExactlyOnceWith("changed");
    } finally { run.history.close(); }
  });

  it("separates the private checkpoint and unresolved gap from delivered alerts", () => {
    const save = (summary: string, delivery: "dispatched" | "silent" | "incomplete") => {
      const h = new TaskHistory(task.taskId, "check", false);
      h.finish({ ...(delivery === "dispatched" ? alert : silent), summary }, delivery);
      h.close();
    };
    save("old recap", "dispatched");
    save("earlier stable", "silent");
    save("previous gap", "incomplete");
    save("latest complete checkpoint", "silent");
    save("latest gap", "incomplete");
    const h = new TaskHistory(task.taskId, "next", true);
    try {
      expect(h.activation).toContain("after completed run #4");
      const context = h.context(10000, true);
      expect(context).toContain('"message":"changed"');
      expect(h.deliveries().delivered).toEqual([{ runId: 1, message: "changed" }]);
      expect(context).toContain("latest complete checkpoint");
      expect(context).toContain("latest gap");
      expect(context).not.toMatch(/old recap|earlier stable|previous gap/);
      expect(h.read(undefined, 2).page).toContain("earlier stable");
      expect(h.context(10000, false)).toContain("previous gap");
    } finally { h.close(); }
  });

  it.each(["sent", "dropped", "failed"] as const)("reconciles Telegram %s after reopening history", async outcome => {
    const outbox = TelegramOutboxService.getInstance();
    await outbox.initializeAsync(1);
    try {
      const id = outbox.enqueuePendingMessage("first", "changed", "offline");
      const run = new ScheduledRun(task, "check", 5000, false);
      run.finish = alert;
      try {
        await run.complete(async () => [{ target: "telegram:first", status: "queued", id }]);
      } finally { run.history.close(); }
      const pending = new TaskHistory(task.taskId, "next", true);
      try {
        expect(pending.read(undefined, 1).delivery).toBe("queued");
        expect(pending.context(5000, true)).toContain("outstandingDoNotResend");
        expect(pending.context(5000, true)).not.toContain(alert.message);
        expect(pending.context(5000, true)).not.toContain(id);
        expect(pending.activation).toContain("No completed runs");
      } finally { pending.close(); }
      if (outcome === "sent") outbox.markSent(id);
      if (outcome === "dropped") outbox.enqueuePendingMessage("first", "new", "offline");
      if (outcome === "failed") outbox.markPermanentFailed(id, "unavailable");
      const next = new TaskHistory(task.taskId, "later", true);
      try {
        expect(next.read(undefined, 1).delivery).toBe(outcome === "sent" ? "dispatched" : "failed");
        expect(next.deliveries().delivered.length).toBe(outcome === "sent" ? 1 : 0);
      } finally { next.close(); }
    } finally { outbox.close(); }
  });

  it("only confirms a complete broadcast after all recipients have accepted it", async () => {
    const outbox = TelegramOutboxService.getInstance();
    await outbox.initializeAsync();
    try {
      const id = outbox.enqueuePendingMessage("second", "changed", "offline");
      const run = new ScheduledRun(task, "check", 5000, false);
      run.finish = alert;
      try {
        await run.complete(async () => [
          { target: "telegram:first", status: "dispatched", id: "1" },
          { target: "telegram:second", status: "queued", id },
        ]);
      } finally { run.history.close(); }
      const partial = new TaskHistory(task.taskId, "next", true);
      try {
        expect(partial.read(undefined, 1).delivery).toBe("partial");
        expect(partial.context(5000, true)).not.toContain("Sent:");
      } finally { partial.close(); }
      outbox.markSent(id);
      const next = new TaskHistory(task.taskId, "later", true);
      try { expect(next.read(undefined, 1).delivery).toBe("dispatched"); } finally { next.close(); }
    } finally { outbox.close(); }
  });

  it("shows complete deliveries newest first in the starting prompt without replaying old private notes", async () => {
    const h = new TaskHistory(task.taskId, "first", false);
    h.finish({ ...alert, summary: "unrelated recap" }, "dispatched");
    h.close();
    const later = new TaskHistory(task.taskId, "second", false);
    later.finish({ ...alert, summary: "current coverage", message: "next event" }, "dispatched");
    later.close();
    const run = new ScheduledRun(task, "third", 5000, true);
    try {
      const instruction = await run.buildInstruction();
      expect(instruction).toContain('"message":"changed"');
      expect(instruction).toContain("next event");
      expect(instruction.indexOf("next event")).toBeLessThan(instruction.indexOf("changed"));
      expect(run.history.deliveries().delivered).toEqual([{runId: 2, message: "next event"}, {runId: 1, message: "changed"}]);
      expect(instruction).toContain("current coverage");
      expect(instruction).not.toContain("unrelated recap");
      expect(run.history.read(undefined, 1).page).toContain("unrelated recap");
    } finally { run.history.close(); }
  });

  it.each(["offline", "available"] as const)("lets a legacy watcher start with an alternative while search is %s", async status => {
    const search = "mcp.searxng.searxng_web_search";
    const reader = "mcp.searxng.web_url_read";
    const watcher = { ...task, tools: [search, reader, "finish_task"], requireAnyResultFrom: [search] };
    const read = vi.fn(async () => 'Article quotes "Navigated to https://example.org/ (HTTP 403)". Service is back.');
    const unused = vi.fn();
    let calls = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        const i = ++calls;
        if (i > 2) throw new Error("Unexpected retry");
        return {
          content: [{ type: "tool-call", toolCallId: "id" + i, toolName: i === 1 ? reader : "finish_task",
            input: JSON.stringify(i === 1 ? {} : alert) }],
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
          usage: { inputTokens: { total: 250 }, outputTokens: { total: 20 } }, warnings: [],
        };
      },
    });
    await configure(model);
    vi.spyOn(McpService.getInstance(), "getTools").mockReturnValue({
      [reader]: tool({ inputSchema: z.object({}), execute: read }),
      ...(status === "available" ? { [search]: tool({ inputSchema: z.object({}), execute: unused }) } : {}),
    });
    const send = vi.fn().mockResolvedValue("accepted");
    await CronAgent.getInstance().executeTaskAsync(watcher, send);
    const first = model.doGenerateCalls[0];
    expect(first.toolChoice?.type).not.toBe("required");
    const names = first.tools?.map(t => t.name) ?? [];
    expect(names).toEqual(expect.arrayContaining([reader, "finish_task", "get_run_history"]));
    expect(names.includes(search)).toBe(status === "available");
    expect(read).toHaveBeenCalledOnce();
    expect(unused).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledExactlyOnceWith(alert.message);
  });

  it("repairs a prose-only failed check with a private result and no further source calls", async () => {
    const name = "mcp.example.reader";
    const watcher = { ...task, tools: [name, "finish_task"] };
    const read = vi.fn(async () => "MCP_TOOL_FAILED 403");
    let step = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        const i = ++step;
        if (i > 3) throw new Error("Unbounded retry");
        const usage = { inputTokens: { total: 250 }, outputTokens: { total: 20 } };
        if (i === 2) return {
          content: [{ type: "text", text: "Unable to access the source." }],
          finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [],
        };
        return {
          content: [{ type: "tool-call", toolCallId: "id" + i, toolName: i === 1 ? name : "finish_task",
            input: JSON.stringify(i === 1 ? {} : { ...silent, summary: "blocked at the first page" }) }],
          finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage, warnings: [],
        };
      },
    });
    await configure(model);
    vi.spyOn(McpService.getInstance(), "getTools").mockReturnValue({
      [name]: tool({ inputSchema: z.object({}), execute: read }),
    });
    const send = vi.fn();
    await CronAgent.getInstance().executeTaskAsync(watcher, send);
    expect(read).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(model.doGenerateCalls[2].tools?.map(t => t.name)).toEqual(["finish_task"]);
    const next = new TaskHistory(task.taskId, "later", true);
    try {
      expect(next.read().runs?.[0]).toMatchObject({ delivery: "silent", summary: "blocked at the first page" });
    } finally { next.close(); }
  });

  it("leaves a watcher’s evidence decision to the agent without a source gate", async () => {
    const legacy = { ...task, tools: ["mcp.example.reader", "finish_task"], requireAnyResultFrom: ["mcp.example.reader"] };
    const run = new ScheduledRun(legacy, "check", 10000, true);
    const send = vi.fn().mockResolvedValue("accepted");
    try {
      const finish = run.tools().finish_task.execute!;
      expect(await finish(alert, { toolCallId: "f", messages: [] })).toEqual({ finished: true });
      await run.complete(send);
      expect(send).toHaveBeenCalledExactlyOnceWith(alert.message);
    } finally { run.history.close(); }
  });

  it("sees ready skill descriptions and loads a relevant skill on demand without granting work tools", async () => {
    vi.stubEnv("HOME", dir);
    await SkillLoaderService.getInstance().loadAllSkillsAsync();
    let calls = 0;
    const steps = [
      { name: "load_skill", input: { skillName: "x-research" } },
      { name: "inspect_variable", input: { name: "load_skill_1", offset: 0, maxChars: 4000 } },
      { name: "finish_task", input: silent },
    ];
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        const step = steps[calls++];
        return {
          content: [{ type: "tool-call", toolCallId: "skill" + calls,
            toolName: step.name, input: JSON.stringify(step.input) }],
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
          usage: { inputTokens: { total: 250 }, outputTokens: { total: 20 } }, warnings: [],
        };
      },
    });
    await configure(model);
    expect((await CronAgent.getInstance().executeTaskAsync(task, vi.fn())).text).toBe("stable");
    expect(calls).toBe(3);
    const names = model.doGenerateCalls[0].tools?.map(t => t.name);
    expect(names).toEqual(expect.arrayContaining(["list_skills", "load_skill", "get_skill_file"]));
    expect(names).not.toContain("fetch_rss");
    expect(names).not.toContain("run_cmd");
    expect(names).not.toContain("write_file");
    const firstPrompt = JSON.stringify(model.doGenerateCalls[0].prompt);
    expect(firstPrompt).toContain("Ready skill catalog");
    expect(firstPrompt).toContain("x-research");
    expect(firstPrompt).toContain("Read public X (Twitter) posts, account timelines and lists");
    expect(firstPrompt).not.toContain("nitter.mizuki.st");
    expect(firstPrompt).not.toContain("Selected skills for this run");
    expect(JSON.stringify(model.doGenerateCalls[2].prompt)).toContain("nitter.mizuki.st");
  });

  it("preloads selected skills into the first user request without an extra model call or work permissions", async () => {
    vi.stubEnv("HOME", dir);
    await SkillLoaderService.getInstance().loadAllSkillsAsync();
    const model = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{ type: "tool-call", toolCallId: "finish-selected", toolName: "finish_task", input: JSON.stringify(silent) }],
        finishReason: { unified: "tool-calls", raw: "tool_calls" },
        usage: { inputTokens: { total: 250 }, outputTokens: { total: 20 } }, warnings: [],
      }),
    });
    await configure(model);
    const selected = { ...task, skills: ["x-research", "missing-skill"] };
    expect((await CronAgent.getInstance().executeTaskAsync(selected, vi.fn())).text).toBe("stable");
    expect(model.doGenerateCalls).toHaveLength(1);
    const first = model.doGenerateCalls[0];
    const user = JSON.stringify(first.prompt.filter(message => message.role === "user"));
    const system = JSON.stringify(first.prompt.filter(message => message.role === "system"));
    expect(user).toContain("Selected skills for this run");
    expect(user).toContain("nitter.mizuki.st");
    expect(user).toContain("Do not use");
    expect(user).toContain("missing-skill");
    expect(user).toContain("Skill unavailable");
    expect(system).not.toContain("nitter.mizuki.st");
    expect(first.tools?.map(t => t.name)).not.toContain("fetch_rss");
    expect(first.tools?.map(t => t.name)).not.toContain("run_cmd");
    expect(first.tools?.map(t => t.name)).not.toContain("write_file");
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
    expect(JSON.stringify(second.prompt)).toContain("lastCheck");
    expect(JSON.stringify(second.prompt)).not.toContain("lastDeliveredRun");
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

it("keeps a reusable lesson private to the task and remembers it across a silent check", async () => {
  const run = new ScheduledRun(task, "start", 10000, false);
  const lesson = "Check column labels before grouping hourly rows.";
  try {
    await run.tools().finish_task.execute!({ ...alert, lesson }, { toolCallId: "f", messages: [] });
    await run.complete(async message => {
      expect(message).toBe(alert.message);
      return "sent";
    });
  } finally { run.history.close(); }
  const next = new TaskHistory(task.taskId, "check", false);
  try { next.finish(silent, "silent"); } finally { next.close(); }
  const again = new TaskHistory(task.taskId, "read", true);
  const other = new TaskHistory("different", "read", true);
  try {
    expect(again.context(1000, true)).toContain(lesson);
    expect(again.context(1000, false)).toContain(lesson);
    expect(again.context(0)).toBe("");
    expect(JSON.stringify(again.deliveries())).not.toContain(lesson);
    expect(other.context(1000, true)).not.toContain(lesson);
  } finally { again.close(); other.close(); }
});
