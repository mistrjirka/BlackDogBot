import type { IScheduledTask } from "../shared/types/index.js";

function literal(text: string): string {
  return text.replace(/\s+/gu, " ").trim().replace(/[\\`*_~[\]<>|]/g, "\\$&");
}

export function formatTaskProblem(task: IScheduledTask, status: "failed" | "skipped", reason: string, now = new Date()): string {
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: task.schedule.timezone, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZoneName: "short",
  }).format(now);
  const detail = reason === "Scheduled task ended without finish_task"
    ? "The agent stopped before submitting a result."
    : reason === "Scheduled check incomplete: no successful source result this run"
    ? "The agent could not retrieve a fresh result."
    : literal(reason);
  const excerpt = detail.length > 360 ? detail.slice(0, 357) + "…" : detail;
  return `## ${status === "failed" ? "Check failed" : "Check skipped"}\n\n**${literal(task.name)}** · ${time}\n\n${excerpt}`;
}
