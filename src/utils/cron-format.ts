import { deliveryFor } from "./scheduled-policy.js";
import type { IScheduledTask, Schedule } from "../shared/types/index.js";

/**
 * Normalizes time parts to ensure hours and minutes are non-negative
 * and minutes is within 0-59 range.
 */
export function normalizeTimeParts(
  parts: { hours: number; minutes: number },
): { hours: number; minutes: number } {
  const safeHours: number = Math.max(0, parts.hours);
  const safeMinutes: number = Math.max(0, parts.minutes);
  const totalMinutes: number = (safeHours * 60) + safeMinutes;
  return {
    hours: Math.floor(totalMinutes / 60),
    minutes: totalMinutes % 60,
  };
}

export function formatSchedule(schedule: Schedule, timezone?: string): string {
  switch (schedule.type) {
    case "interval": {
      const everyStr: string = `every ${schedule.every.hours}h ${schedule.every.minutes}m`;
      const offset = schedule.offsetFromDayStart;
      const hasOffset: boolean = offset.hours > 0 || offset.minutes > 0;
      const offsetStr: string = hasOffset
        ? ` (+${offset.hours}h ${offset.minutes}m from day start)`
        : "";
      const tz: string = schedule.timezone || timezone || "UTC";
      return `${everyStr}${offsetStr} (${tz})`;
    }
    case "once": {
      return `once: ${formatRunAtLocal(schedule.runAt, schedule.timezone || timezone)}`;
    }
    default:
      return JSON.stringify(schedule);
  }
}

function formatRunAtLocal(runAtIso: string, timezone?: string): string {
  const runAt: Date = new Date(runAtIso);
  const tz: string = timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

  const weekday: string = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
  }).format(runAt);

  const datePart: string = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(runAt);

  const timePart: string = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(runAt);

  return `${weekday} ${datePart} ${timePart} (${tz})`;
}

export function formatScheduledTask(task: IScheduledTask, timezone?: string): string {
  const lines: string[] = [];

  lines.push(`Task ID: ${task.taskId}`);
  lines.push(`Name: ${task.name}`);
  lines.push(`Description: ${task.description}`);
  lines.push(`Schedule: ${formatSchedule(task.schedule, timezone)}`);
  lines.push(`Tools: [${task.tools.join(", ")}]`);
  lines.push(`Enabled: ${task.enabled}`);
  lines.push(`Delivery: ${deliveryFor(task)}`);
  if (task.requireAnyResultFrom?.length) lines.push(`Requires a result from: ${task.requireAnyResultFrom.join(", ")}`);
  lines.push(`Message Dedup Enabled: ${task.messageDedupEnabled}`);
  lines.push("");
  lines.push("Instructions:");
  lines.push(task.instructions);

  return lines.join("\n");
}
