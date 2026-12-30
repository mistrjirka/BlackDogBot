import { describe, expect, it, vi } from "vitest";
import { migrateLegacyTimedTask } from "../../../src/migrations/legacy-timed-tasks.js";
import { verifyCronInstructionsAsync } from "../../../src/tools/cron-task-helper.js";
import { conciseToolDescriptions } from "../../../src/agent/tool-descriptions.js";
import { deliverySettings, deliveryFor, monitoringDefaults } from "../../../src/utils/scheduled-policy.js";
import { SchedulerService } from "../../../src/services/scheduler.service.js";
import type { IScheduledTask } from "../../../src/shared/types/index.js";
import { scheduleCreateTool, scheduleEditTool } from "../../../src/tools/merged-tools.tool.js";
import { editInstructionsTool } from "../../../src/tools/edit-instructions.tool.js";

const { verify, context } = vi.hoisted(() => ({
  verify: vi.fn(async ({ prompt }: { prompt: string }) => ({ object: { isClear: false, missingContext: prompt } })),
  context: vi.fn(async (tools: string[]) => "Allowed: " + tools.join(", ")),
}));

vi.mock("../../../src/services/config.service.js", () => ({
  ConfigService: { getInstance: () => ({ getConfig: () => ({ scheduler: { timezone: "UTC" } }) }) },
}));
vi.mock("../../../src/utils/cron-tool-context.js", () => ({ buildCronToolContextBlockAsync: context }));
vi.mock("../../../src/utils/llm-retry.js", () => ({ generateObjectWithRetryAsync: verify }));
vi.mock("../../../src/services/ai-provider.service.js", () => ({
  AiProviderService: { getInstance: () => ({ getModel: () => ({}) }) },
}));
vi.mock("../../../src/services/skill-loader.service.js", () => ({
  SkillLoaderService: { getInstance: () => ({ getAvailableSkills: () => [{ name: "scheduled-tasks" }, { name: "news-digest" }] }) },
}));

describe("scheduled task authoring", () => {
  it.each(["on_match", "every_run", "silent"] as const)("keeps %s delivery independent of the selected tools", (mode) => {
    const stored = deliverySettings(mode, ["fetch_rss", "send_message", "finish_task", "run_code", "inspect_variable", "list_skills", "load_skill", "get_skill_file"]);
    expect(deliveryFor(stored)).toBe(mode);
    expect(stored.notifyUser).toBe(mode === "every_run");
    expect(stored.tools).toEqual(mode === "silent" ? ["fetch_rss"] : ["fetch_rss", "finish_task"]);
    expect(deliveryFor(deliverySettings(mode, []))).toBe(mode);
  });

  it("loads an older watcher without requiring or granting an obsolete source tool", () => {
    const tools = ["fetch_rss", "finish_task"];
    const { task } = migrateLegacyTimedTask({
      taskId: "watch", name: "Updates", instructions: "Check for new bulletins.",
      schedule: { type: "interval", every: { hours: 1, minutes: 0 }, offsetFromDayStart: { hours: 0, minutes: 0 } },
      tools, notifyUser: false, requireAnyResultFrom: ["mcp.searxng.web_url_read"],
      createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    }, { defaultTimezone: "UTC" });
    expect(task.tools).toEqual(tools);
  });

  it("treats a legacy send_message task as conditional", () => {
    expect(deliveryFor({ notifyUser: false, tools: ["send_message"] })).toBe("on_match");
  });

  it("stores daily clock time as one run per day with notification permission", async () => {
    const input = scheduleCreateTool.inputSchema.parse({
      kind: "daily", name: "Deals", description: "Tickets", instructions: "Alert on new fares",
      hour: 9, minute: 0, timezone: "Europe/Prague", delivery: "on_match", tools: ["fetch_rss", "run_code"], skills: ["news-digest"],
      requireAnyResultFrom: ["mcp.searxng.web_url_read", "run_cmd"],
    });
    expect(input).not.toHaveProperty("requireAnyResultFrom");
    const scheduler = SchedulerService.getInstance();
    const list = vi.spyOn(scheduler, "getAllTasks").mockReturnValue([]);
    const save = vi.spyOn(scheduler, "addTaskAsync").mockResolvedValue(undefined);
    try {
      verify.mockResolvedValueOnce({ object: { isClear: true, missingContext: "" } });
      await scheduleCreateTool.execute!(input, { toolCallId: "create", messages: [], context: undefined });
      const task = save.mock.calls[0][0];
      expect(task.schedule).toEqual({ type: "interval", every: { hours: 24, minutes: 0 },
        offsetFromDayStart: { hours: 9, minutes: 0 }, timezone: "Europe/Prague" });
      expect(task.tools).toEqual(["fetch_rss", "finish_task"]);
      expect(task.skills).toEqual(["news-digest"]);
      expect(verify.mock.lastCall![0].prompt).toContain("Skills preloaded each run: news-digest");
      expect(deliveryFor(task)).toBe("on_match");
      expect(scheduleCreateTool.inputSchema.safeParse({ ...input, timezone: "Bad/Zone" }).success).toBe(false);
    } finally { save.mockRestore(); list.mockRestore(); }
  });

  it("passes the exact local reminder time and policy through the merged tool", async () => {
    const input = scheduleCreateTool.inputSchema.parse({
      kind: "once", name: "Reminder", description: "Basil", instructions: "Water the basil",
      year: 2090, month: 1, day: 4, hour: 10, minute: 0, timezone: "Europe/Prague", delivery: "every_run",
    });
    const scheduler = SchedulerService.getInstance();
    const save = vi.spyOn(scheduler, "addTaskAsync").mockResolvedValue(undefined);
    try {
      verify.mockResolvedValueOnce({ object: { isClear: true, missingContext: "" } });
      await scheduleCreateTool.execute!(input, { toolCallId: "create", messages: [], context: undefined });
      const task = save.mock.calls[0][0];
      expect(task.schedule).toMatchObject({ runAt: "2090-01-04T09:00:00.000Z", timezone: "Europe/Prague" });
      expect(task.notifyUser).toBe(true);
      expect(verify.mock.lastCall![0].prompt).toContain("2090-01-04 10:00:00 (Europe/Prague)");
      expect(verify.mock.lastCall![0].prompt).not.toContain(monitoringDefaults("interval"));
    } finally { save.mockRestore(); }
  });

  it("preserves conditional delivery on work tool edits and saved local time on timezone edits", async () => {
    const scheduler = SchedulerService.getInstance();
    const task = { taskId: "test", tools: ["send_message"], notifyUser: false,
      schedule: { type: "once", timezone: "Europe/Prague", runAt: "2090-01-04T09:00:00.000Z" } } as IScheduledTask;
    const get = vi.spyOn(scheduler, "getTaskAsync").mockResolvedValue(task);
    const update = vi.spyOn(scheduler, "updateTaskAsync").mockResolvedValue(undefined);
    try {
      const input = scheduleEditTool.inputSchema.parse({
        kind: "once", taskId: "test", tools: ["fetch_rss"], skills: [], timezone: "UTC",
        requireAnyResultFrom: ["mcp.searxng.web_url_read", "run_cmd"],
      });
      expect(input).not.toHaveProperty("requireAnyResultFrom");
      await scheduleEditTool.execute!(input, { toolCallId: "edit", context: undefined, messages: [{
        role: "assistant", content: [{ type: "tool-call", toolCallId: "read", toolName: "get_timed", input: { taskId: "test" } }],
      }] });
      expect(update).toHaveBeenCalledWith("test", expect.objectContaining({
        notifyUser: false, tools: ["fetch_rss", "finish_task"], skills: [],
        schedule: expect.objectContaining({ timezone: "UTC", runAt: "2090-01-04T10:00:00.000Z" }),
      }));
    } finally { get.mockRestore(); update.mockRestore(); }
  });

  it("rejects unknown ready skill names before verification", async () => {
    const result = await verifyCronInstructionsAsync({
      taskType: "interval", tools: ["fetch_rss"], skills: ["typo"], instructions: "Read news",
      notifyUser: false, schedule: { type: "interval", every: { hours: 1, minutes: 0 },
        offsetFromDayStart: { hours: 0, minutes: 0 }, timezone: "UTC" },
    });
    expect(result.isClear).toBe(false);
    expect(result.missingContext).toContain("Unavailable skill(s): typo");
  });

  it("points both chat operations at the same guide after description compaction", () => {
    const tools = conciseToolDescriptions({ schedule_create: scheduleCreateTool, edit_instructions: editInstructionsTool });
    expect(tools.schedule_create.description).toContain("scheduled-tasks");
    expect(tools.edit_instructions.description).toContain("scheduled-tasks");
  });

  it.each([
    { tools: ["finish_task"] },
    { tools: ["load_skill", "fetch_rss", "finish_task"] },
  ])("exposes ready skills to every schedule's verifier with $tools", async ({ tools }) => {
    const instructions = "Report changes in the city bulletin.";
    const result = await verifyCronInstructionsAsync({
      taskType: "interval", tools, instructions, notifyUser: false,
      schedule: { type: "interval", every: { hours: 24, minutes: 0 }, offsetFromDayStart: { hours: 8, minutes: 0 }, timezone: "Europe/Prague" },
    });
    expect(context).toHaveBeenCalledWith(expect.arrayContaining([...tools, "get_run_history", "run_code", "finish_task", "list_skills", "load_skill", "get_skill_file"]));
    const prompt = verify.mock.lastCall![0].prompt;
    expect(result.isClear).toBe(false);
    expect(prompt).toContain(instructions);
    expect(prompt).toContain(monitoringDefaults("interval"));
    expect(prompt).toContain("Europe/Prague");
    expect(prompt).toContain("news-digest");
    expect(prompt).not.toMatch(/via load_skill: .*scheduled-tasks/);
    expect(prompt).toContain("do not require tables");
  });
});
