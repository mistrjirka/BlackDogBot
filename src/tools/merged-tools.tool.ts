import { tool, type Tool, type ToolExecutionOptions } from "ai";
import { z } from "zod";
import { resolveTimezone } from "../utils/time.js";
import { deliveryFor, deliverySchema, deliverySettings } from "../utils/scheduled-policy.js";
import { observationToolsSchema } from "../shared/schemas/cron.schemas.js";
import { SchedulerService } from "../services/scheduler.service.js";

import {
  addOnceToolInputSchema,
  addIntervalToolInputSchema,
  editOnceToolInputSchema,
  editIntervalToolInputSchema,
  runCmdInputToolInputSchema,
  getCmdStatusToolInputSchema,
  getCmdOutputToolInputSchema,
  waitForCmdToolInputSchema,
  stopCmdToolInputSchema,
} from "../shared/schemas/tool-schemas.js";
import { addOnceTool } from "./add-once.tool.js";
import { addIntervalTool } from "./add-interval.tool.js";
import { editOnceTool } from "./edit-once.tool.js";
import { editIntervalTool } from "./edit-interval.tool.js";
import { runCmdInputTool } from "./run-cmd-input.tool.js";
import { getCmdStatusTool } from "./get-cmd-status.tool.js";
import { getCmdOutputTool } from "./get-cmd-output.tool.js";
import { waitForCmdTool } from "./wait-for-cmd.tool.js";
import { stopCmdTool } from "./stop-cmd.tool.js";

type LegacyTool = Tool<unknown, unknown>;

/** Preserve existing implementation and validation, with a smaller, stable
 * discriminator-based model-facing interface. Legacy tools remain exported
 * for cron runners and older tasks but are not advertised to chat models. */
async function dispatch(
  original: LegacyTool,
  values: Record<string, unknown>,
  options: ToolExecutionOptions<unknown>,
): Promise<unknown> {
  if (!original.execute) return { success: false, error: "Tool execution unavailable" };
  return await original.execute(values, options);
}

const timePart = z.object({ hours: z.number().int(), minutes: z.number().int() });

const scheduleCommon = {
  kind: z.enum(["once", "interval"]).describe("Once = single date/time; interval = recurring"),
  name: z.string().min(1).optional(),
  description: z.string().min(1).optional(),
  instructions: z.string().min(1).optional(),
  tools: z.array(z.string().min(1)).min(1).optional(),
  year: z.number().int().optional(),
  month: z.number().int().optional(),
  day: z.number().int().optional(),
  hour: z.number().int().optional(),
  minute: z.number().int().optional(),
  every: timePart.optional(),
  offsetFromDayStart: timePart.optional(),
  timezone: z.string().min(1).refine(tz => resolveTimezone(tz) === tz, "Use a valid IANA timezone").optional(),
  delivery: deliverySchema.optional(),
  requireAnyResultFrom: observationToolsSchema,
  messageDedupEnabled: z.boolean().optional(),
  enabled: z.boolean().optional(),
};

const pendingIntervals = new Set<string>();
const scheduleName = (name: string) => name.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");

export const scheduleCreateTool = tool({
  description: "Schedule an agent to follow instructions on each run. Use search_timed first and consult the scheduled-tasks skill before drafting. For a daily clock time use daily with hour and minute. For other recurring jobs use interval with every and offsetFromDayStart. once requires year/month/day/hour/minute.",
  inputSchema: z.object(scheduleCommon).omit({ enabled: true }).extend({
    kind: z.enum(["once", "daily", "interval"]).describe("daily for one run per day at a local hour and minute. interval for other repeating schedules."),
    name: z.string().trim().min(1),
    description: z.string().trim().min(1),
    instructions: z.string().trim().min(1).describe("Self-contained job without main chat context. For watchers state sources and criteria, where to stop on the first run, what to compare with the last complete summary, when to alert and what to do if coverage is incomplete. For reminders give the reminder text."),
    tools: z.array(z.string().min(1)).optional().describe("Exact tools needed for the work. Omit for a simple reminder. Delivery and history are automatic."),
    delivery: deliverySchema,
    every: timePart.optional().describe("Interval duration between runs. A clock time belongs in offsetFromDayStart."),
    offsetFromDayStart: timePart.optional().describe("Interval only. Local start time from midnight."),
  }),
  execute: async (input, options) => {
    const { kind, delivery, tools, ...fields } = input;
    if (!delivery) return { success: false, error: "Choose delivery: on_match, every_run or silent." };
    const rest = { ...fields, ...deliverySettings(delivery, tools ?? [], fields.requireAnyResultFrom) };
    if (kind === "daily") {
      if (fields.hour === undefined || fields.minute === undefined) {
        return { success: false, error: "For daily provide hour and minute in local time." };
      }
      rest.every = { hours: 24, minutes: 0 };
      rest.offsetFromDayStart = { hours: fields.hour, minutes: fields.minute };
    }
    const schema = kind === "once" ? addOnceToolInputSchema : addIntervalToolInputSchema;
    const result = schema.safeParse(rest);
    if (!result.success) return { success: false, error: result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
    if (kind === "once") return dispatch(addOnceTool as LegacyTool, result.data, options);

    // Check before instruction verification, which can run long enough for a retry.
    const key = scheduleName(result.data.name);
    const existing = SchedulerService.getInstance().getAllTasks().find(task =>
      task.schedule.type === "interval" && scheduleName(task.name) === key);
    if (existing) return {
      success: false, taskId: existing.taskId, enabled: existing.enabled, schedule: existing.schedule,
      error: "Recurring task already exists. Inspect it with get_timed. Use schedule_edit or edit_instructions for requested changes. Give distinct monitors distinct names.",
    };
    if (pendingIntervals.has(key)) return { success: false, error: "Creation already in progress. Check search_timed before retrying." };
    pendingIntervals.add(key);
    try {
      return await dispatch(addIntervalTool as LegacyTool, result.data, options);
    } finally {
      pendingIntervals.delete(key);
    }
  },
});

export const scheduleEditTool = tool({
  description: "Edit a saved task after get_timed. kind=once edits its date/time; kind=interval edits its recurrence. Use edit_instructions separately for its instructions.",
  inputSchema: z.object({ ...scheduleCommon, taskId: z.string().min(1) }).omit({ instructions: true }),
  execute: async (input, options) => {
    const { kind, delivery, tools, ...fields } = input;
    const rest: typeof fields & { tools?: string[]; notifyUser?: boolean } = { ...fields };
    if (delivery || tools || fields.requireAnyResultFrom?.length) {
      const current = await SchedulerService.getInstance().getTaskAsync(fields.taskId);
      if (!current) return { success: false, error: "Task not found. Check get_timed." };
      Object.assign(rest, deliverySettings(delivery ?? deliveryFor(current), tools ?? current.tools, fields.requireAnyResultFrom));
    }
    const schema = kind === "once" ? editOnceToolInputSchema : editIntervalToolInputSchema;
    const result = schema.safeParse(rest);
    if (!result.success) return { success: false, error: result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
    return dispatch((kind === "once" ? editOnceTool : editIntervalTool) as LegacyTool, result.data, options);
  },
});

export const processTool = tool({
  description: "Manage an existing background run_cmd handle. action=status, output, wait, input or stop. Input accepts text or controlKey (CTRL_C, CTRL_D, TAB etc.). Wait doesn't kill processes.",
  inputSchema: z.object({
    action: z.enum(["status", "output", "wait", "input", "stop"]),
    handleId: z.string().min(1),
    input: z.string().optional(),
    controlKey: z.enum(["CTRL_C", "CTRL_D", "CTRL_U", "TAB", "ENTER", "ESCAPE", "DELETE"]).optional(),
    appendNewline: z.boolean().optional(),
    closeStdin: z.boolean().optional(),
    channel: z.enum(["stdout", "stderr", "both"]).optional(),
    maxBytes: z.number().int().positive().optional(),
    timeoutMs: z.number().int().positive().optional(),
    signal: z.enum(["SIGTERM", "SIGKILL", "SIGINT"]).optional(),
  }),
  execute: async ({ action, ...input }, options) => {
    const entry = {
      status: { schema: getCmdStatusToolInputSchema, legacy: getCmdStatusTool },
      output: { schema: getCmdOutputToolInputSchema, legacy: getCmdOutputTool },
      wait: { schema: waitForCmdToolInputSchema, legacy: waitForCmdTool },
      input: { schema: runCmdInputToolInputSchema, legacy: runCmdInputTool },
      stop: { schema: stopCmdToolInputSchema, legacy: stopCmdTool },
    }[action];
    const parsed = entry.schema.safeParse(input);
    if (!parsed.success) return { success: false, error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
    return dispatch(entry.legacy as LegacyTool, parsed.data, options);
  },
});
