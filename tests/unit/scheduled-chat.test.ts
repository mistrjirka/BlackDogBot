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
import { formatTaskProblem } from "../../src/agent/scheduled-alert.js";
import { Bot } from "grammy";
import { TelegramAdapter } from "../../src/platforms/telegram/adapter.js";
import { formatScheduledTask } from "../../src/utils/cron-format.js";
import { ScheduledRun, scheduledPrompt } from "../../src/agent/scheduled-run.js";
import { migrateTaskHistory } from "../../src/migrations/task-history.js";
import { connect } from "@lancedb/lancedb";
import { TelegramOutboxService } from "../../src/services/telegram-outbox.service.js";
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

  it("gives a search watcher one late research reminder without requiring any number of reads", async () => {
    const name = "mcp.searxng.searxng_web_search";
    const reader = "mcp.searxng.web_url_read";
    const watcher = { ...task, tools: [name, reader, "finish_task"], requireAnyResultFrom: [name] };
    let calls = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        const i = ++calls;
        if (i > 3) throw new Error("Unexpected retry");
        return {
          content: [{ type: "tool-call", toolCallId: "id" + i, toolName: i < 3 ? name : "finish_task",
            input: JSON.stringify(i < 3 ? { query: "query " + i } : silent) }],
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
    // The SDK retains the hint in the running context. No fresh insertion
    // or side effect is allowed on subsequent searches.
    expect(prompts[2].match(/Scheduled workflow reminder/g)).toHaveLength(1);
    expect(prompts[2].lastIndexOf("query 2")).toBeGreaterThan(prompts[2].indexOf("Scheduled workflow reminder"));
    expect(read).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("lets the same watcher reconsider a copied opening once without suppressing a real recurrence", async () => {
    const old = { ...alert, message: "Earlier status. ".repeat(15) + "Platform 2." };
    const previous = new TaskHistory(task.taskId, "first", false);
    previous.finish(old, "dispatched");
    previous.close();
    for (const choice of [silent, old, { ...alert, message: "Platform 3." }]) {
      const job = new ScheduledRun(task, "again", 5000, true);
      const send = vi.fn().mockResolvedValue("accepted");
      try {
        const finish = job.tools().finish_task.execute!;
        const opts = { toolCallId: "review", messages: [] };
        expect(await finish({ ...old, message: old.message + " More text." }, opts)).toMatchObject({finished:false});
        expect(job.shouldStop).toBe(false);
        expect(await finish(choice === old ? { ...choice, repeatEvent: "Platform 2 closed again after reopening" } : choice, opts)).toMatchObject({finished:true});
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
      expect(job.instruction).toBe("activation");
      const page = job.history.deliveries();
      expect(page.delivered.map(entry => entry.runId)).toEqual([8, 6, 5, 4, 3]);
      expect(page.delivered[0].message).toContain("chars omitted");
      expect(job.history.deliveries(page.nextBefore ?? undefined).delivered.map(entry => entry.runId)).toEqual([2, 1]);
      const get = job.tools().get_run_history.execute!;
      const opts = { toolCallId: "page", messages: [] };
      expect(await get({ deliveredOnly: true, runId: 7 }, opts)).toEqual({ delivered: [], nextBefore: null });
      expect(await get({ deliveredOnly: true, runId: 8 }, opts)).toEqual({ delivered: [{ runId: 8, message: long }], nextBefore: null });
    } finally { job.history.close(); }
  });

  it("holds the same stale tail when the only correction was removing a private run number", async () => {
    const recap = "Old background and prior observations about the previous event. ".repeat(5);
    const old = new TaskHistory(task.taskId, "earlier", false);
    old.finish({ ...alert, message: "Different opening.\n\n" + recap }, "dispatched");
    old.close();
    const later = new TaskHistory(task.taskId, "latest", false);
    later.finish({ ...alert, summary: "Private observation", message: "Another update" }, "dispatched");
    later.close();
    const job = new ScheduledRun(task, "again", 5000, false);
    const send = vi.fn().mockResolvedValue("accepted");
    try {
      expect(job.instruction).not.toContain(recap);
      expect(job.instruction).toContain("Private observation");
      const opts = { toolCallId: "review", messages: [] };
      const tools = job.tools();
      const finish = tools.finish_task.execute!;
      const entries = await tools.get_run_history.execute!({ deliveredOnly: true }, opts);
      expect(JSON.stringify(entries)).not.toContain("Private observation");
      expect(JSON.stringify(entries)).toContain("Another update");
      const updated = "**Station closed**\n\n- [New entrance](https://rail.example/new)";
      const noisy = updated + "\n\nDetails: " + recap;
      for (const message of ["Since run #2: " + noisy, noisy]) {
        expect(await finish({ ...alert, message }, opts)).toMatchObject({
          finished: false, review: expect.stringContaining("paragraph(s) 3"),
        });
        expect(job.finish).toBeUndefined();
      }
      expect(await finish({ ...alert, message: updated }, opts)).toMatchObject({finished:true});
      await job.complete(send);
      expect(send).toHaveBeenCalledExactlyOnceWith(updated);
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

  it("stops a failed review without broadcasting or advancing the comparison checkpoint", async () => {
    const old = new TaskHistory(task.taskId, "earlier", false);
    old.finish(alert, "dispatched");
    old.close();
    const job = new ScheduledRun(task, "again", 5000, false);
    const send = vi.fn();
    try {
      const finish = job.tools().finish_task.execute!;
      for (let i=0; i<3; i++) expect(await finish(alert, {toolCallId:"repeat", messages:[]})).toMatchObject({finished:false});
      expect(job.shouldStop).toBe(true);
      await expect(job.complete(send)).rejects.toThrow("still required review");
      expect(send).not.toHaveBeenCalled();
    } finally { job.history.close(); }
    const after = new TaskHistory(task.taskId, "after", true);
    try {
      expect(after.read().runs?.[0].delivery).toBe("incomplete");
      expect(after.activation).toContain("after completed run #1");
    } finally { after.close(); }
  });

  it("offers one review for private run references while leaving unrelated identifiers alone", async () => {
    const h = new TaskHistory(task.taskId, "first", false);
    h.finish(alert, "dispatched");
    h.close();
    const checkpoint = new TaskHistory(task.taskId, "second", false);
    checkpoint.finish(silent, "silent");
    checkpoint.close();
    for (const [message, review] of [
      ["Compared with run #1, new price", true],
      ["New price since Run #2", true],
      ["See issue #1 and public run #200", false],
    ] as const) {
      const job = new ScheduledRun(task, "again", 5000, true);
      try {
        const finish = job.tools().finish_task.execute!;
        const opts = { toolCallId: "check", messages: [] };
        const result = await finish({ ...alert, message }, opts);
        expect(result).toMatchObject({ finished: !review });
        if (review) {
          expect(result).toMatchObject({ review: expect.stringContaining("internal run numbers") });
          expect(job.shouldStop).toBe(false);
          expect(await finish({ ...alert, message }, opts)).toMatchObject({ finished: true });
        }
        expect(job.finish?.message).toBe(message);
      } finally { job.history.close(); }
    }
  });

  it("passes the model's Markdown unchanged from a web watcher to Telegram and history", async () => {
    const name = "mcp.searxng.searxng_web_search";
    const watcher = { ...task, tools: [name, "finish_task"], requireAnyResultFrom: [name] };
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
    expect(Object.keys(finish.inputSchema.properties ?? {}).sort()).toEqual(["message", "notify", "summary"]);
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
          expect(examples[0].message).not.toContain("€8");
          expect(examples[0].summary).toContain("€8");
          expect(examples[1]).toMatchObject({ notify: false, message: "" });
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
      expect(context).not.toContain("Sent: changed");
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
        expect(pending.context(5000, true)).not.toContain("Sent:");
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

  it("retrieves dispatched messages on demand without replaying them in the starting prompt", () => {
    const h = new TaskHistory(task.taskId, "first", false);
    h.finish({ ...alert, summary: "unrelated recap" }, "dispatched");
    h.close();
    const later = new TaskHistory(task.taskId, "second", false);
    later.finish({ ...alert, summary: "current coverage", message: "next event" }, "dispatched");
    later.close();
    const run = new ScheduledRun(task, "third", 5000, true);
    try {
      expect(run.instruction).not.toContain("Sent: changed");
      expect(run.instruction).not.toContain("next event");
      expect(run.history.deliveries().delivered).toEqual([{runId: 2, message: "next event"}, {runId: 1, message: "changed"}]);
      expect(run.instruction).toContain("current coverage");
      expect(run.instruction).not.toContain("unrelated recap");
      expect(run.history.read(undefined, 1).page).toContain("unrelated recap");
    } finally { run.history.close(); }
  });

  it.each(['Section "main" not found in the content.', "MCP_TOOL_FAILED 403", "No content returned.", "📄 Content Warning: Page fetched but appears empty after conversion (https://example.org)"])(
    "retains an incomplete check without sending, replacing the baseline or claiming coverage: %s", async text => {
      const h = new TaskHistory(task.taskId, "start", false);
      h.finish(alert, "dispatched");
      h.close();
      const watcher = { ...task, tools: ["probe", "finish_task"], requireAnyResultFrom: ["probe"] };
      const run = new ScheduledRun(watcher, "check", 5000, false);
      const send = vi.fn();
      try {
        run.onStep([
          { role: "assistant", content: [{ type: "tool-call", toolName: "probe", toolCallId: "p", input: {} }] },
          { role: "tool", content: [{ type: "tool-result", toolName: "probe", toolCallId: "p",
            output: { type: "content", value: [{ type: "text", text }] } }] },
        ]);
        const finish = run.tools().finish_task.execute!;
        const opts = { toolCallId: "id", messages: [] };
        expect(await finish(alert, opts)).toHaveProperty("error");
        expect(await finish({ ...silent, summary: "retry page two" }, opts)).toEqual({ finished: true });
        await expect(run.complete(send)).rejects.toThrow("no successful source");
        expect(send).not.toHaveBeenCalled();
      } finally { run.history.close(); }
      const next = new ScheduledRun(watcher, "later", 5000, true);
      try {
        expect(next.instruction).toContain('"lastDeliveredRun":1');
        expect(next.instruction).toContain("retry page two");
        expect(next.history.read().runs?.[0]).toMatchObject({ delivery: "incomplete", summary: "retry page two" });
      } finally { next.history.close(); }
    });

  it("keeps a private gap when a required tool is unavailable before the first step", async () => {
    const model = new MockLanguageModelV4({});
    await configure(model);
    vi.spyOn(McpService.getInstance(), "getTools").mockReturnValue({});
    const name = "mcp.example.unavailable";
    const watcher = { ...task, tools: [name, "finish_task"], requireAnyResultFrom: [name] };
    const send = vi.fn();
    await expect(CronAgent.getInstance().executeTaskAsync(watcher, send)).rejects.toThrow("required tools unavailable");
    expect(send).not.toHaveBeenCalled();
    const next = new TaskHistory(task.taskId, "after", true);
    try {
      expect(next.read().runs?.[0]).toMatchObject({ delivery: "incomplete", summary: "No required source was checked." });
    } finally { next.close(); }
  });

  it("repairs a prose-only failed check with a private result and no further source calls", async () => {
    const name = "mcp.example.reader";
    const watcher = { ...task, tools: [name, "finish_task"], requireAnyResultFrom: [name] };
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
    await expect(CronAgent.getInstance().executeTaskAsync(watcher, send)).rejects.toThrow("no successful source");
    expect(read).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(model.doGenerateCalls[2].tools?.map(t => t.name)).toEqual(["finish_task"]);
    const next = new TaskHistory(task.taskId, "later", true);
    try {
      expect(next.read().runs?.[0]).toMatchObject({ delivery: "incomplete", summary: "blocked at the first page" });
    } finally { next.close(); }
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
