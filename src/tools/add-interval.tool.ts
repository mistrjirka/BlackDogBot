import { tool } from "ai";
import { addIntervalToolInputSchema } from "../shared/schemas/tool-schemas.js";
import { filterInvalidTools, getAvailableCronToolNames } from "../utils/cron-tool-validation.js";
import { SchedulerService } from "../services/scheduler.service.js";
import { buildTaskRecord, verifyCronInstructionsAsync } from "./cron-task-helper.js";
import { ConfigService } from "../services/config.service.js";
import { LoggerService } from "../services/logger.service.js";
import { extractErrorMessage } from "../utils/error.js";
import { normalizeTimeParts } from "../utils/cron-format.js";
import { resolveTimezone } from "../utils/time.js";
import type { IScheduledTask, Schedule } from "../shared/types/index.js";

//#region Interfaces

interface IAddIntervalResult {
  taskId: string;
  success: boolean;
  displaySummary?: string;
  error?: string;
}

//#endregion Interfaces

//#region Const

const TOOL_NAME: string = "add_interval";
const TOOL_DESCRIPTION: string =
  "Add a new RECURRING scheduled task that runs repeatedly at fixed intervals until deleted. " +
  "Use for: periodic monitoring, recurring reports, ongoing data collection. " +
  "If uncertain whether a request is recurring or one-time, default to this tool. " +
  "Required inputs: name, description, instructions, tools, every (hours/minutes), offsetFromDayStart (hours/minutes), notifyUser. " +
  "Optional inputs: timezone. " +
  "Common intervals: every={hours:1,minutes:0}, every={hours:2,minutes:0}, every={hours:24,minutes:0}. " +
  "For ONE-TIME tasks (runs once), use add_once instead. " +
  "List finish_task for conditional alerts. Each job saves its own history. " +
  "If task instructions use table-storage tools, create required table(s) first using create_table, then reference explicit table names in the instructions.";

//#endregion Const

//#region Private methods

function _buildSchedule(
  every: { hours: number; minutes: number },
  offsetFromDayStart: { hours: number; minutes: number },
  timezone: string,
): Schedule {
  return {
    type: "interval",
    every,
    offsetFromDayStart,
    timezone,
  };
}

//#region Tool

export const addIntervalTool = tool({
  description: TOOL_DESCRIPTION,
  inputSchema: addIntervalToolInputSchema,
  execute: async ({
    name,
    description,
    instructions,
    tools,
    every,
    offsetFromDayStart,
    timezone,
    notifyUser,
    requireAnyResultFrom,
    messageDedupEnabled,
  }: {
    name: string;
    description: string;
    instructions: string;
    tools: string[];
    every: { hours: number; minutes: number };
    offsetFromDayStart: { hours: number; minutes: number };
    timezone?: string;
    notifyUser: boolean;
    requireAnyResultFrom?: string[];
    messageDedupEnabled?: boolean;
  }): Promise<IAddIntervalResult> => {
    const logger: LoggerService = LoggerService.getInstance();

    try {
      const invalidTools: string[] = filterInvalidTools(tools);
      if (invalidTools.length > 0) {
        return {
          taskId: "",
          success: false,
          error: `Invalid tool name(s): ${invalidTools.join(", ")}. Valid tools: ${getAvailableCronToolNames().join(", ")}`,
        };
      }

      logger.debug(`[${TOOL_NAME}] Verifying instructions for: ${name}`);

      const verificationResult = await verifyCronInstructionsAsync({
        instructions,
        tools,
        taskType: "interval",
      });

      if (!verificationResult.isClear) {
        const errorMsg = `REJECTED. ${verificationResult.missingContext} → Solution: Embed the missing information directly into the \`instructions\` parameter. Scheduled agents have no access to external files unless you add explicit \`read_file\` steps.`;
        logger.warn(`[${TOOL_NAME}] Task rejected: ${errorMsg}`);
        return { taskId: "", success: false, error: errorMsg };
      }

      const effectiveOffsetFromDayStart: { hours: number; minutes: number } =
        normalizeTimeParts(offsetFromDayStart);

      const requestedTimezone: string = timezone ?? ConfigService.getInstance().getConfig().scheduler.timezone ?? "UTC";
      const effectiveTimezone: string = resolveTimezone(requestedTimezone);
      const builtSchedule: Schedule = _buildSchedule(
        every,
        effectiveOffsetFromDayStart,
        effectiveTimezone,
      );

      const task: IScheduledTask = buildTaskRecord({
        name,
        description,
        instructions,
        tools,
        schedule: builtSchedule,
        notifyUser,
        requireAnyResultFrom,
        messageDedupEnabled,
      });
      const taskId: string = task.taskId;

      await SchedulerService.getInstance().addTaskAsync(task);

      const offsetStr: string =
        effectiveOffsetFromDayStart.hours > 0 || effectiveOffsetFromDayStart.minutes > 0
          ? ` (+${effectiveOffsetFromDayStart.hours}h ${effectiveOffsetFromDayStart.minutes}m from day start)`
          : "";

      const displaySummary =
        `Created interval task "${name}" (ID: ${taskId})\n` +
        `Schedule: every ${every.hours}h ${every.minutes}m${offsetStr} (${effectiveTimezone})\n` +
        `Tools: [${tools.join(", ")}]`;

      return { taskId, success: true, displaySummary };
    } catch (error: unknown) {
      const errorMessage: string = extractErrorMessage(error);
      logger.error(`[${TOOL_NAME}] Failed to add task: ${errorMessage}`);

      return { taskId: "", success: false, error: errorMessage };
    }
  },
});

//#endregion Tool
